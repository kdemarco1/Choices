// ---------------------------------------------------------------------------
// GAME LOGIC — a real 3D scene via Three.js, one continuous map (no more
// separate exterior/interior spaces or teleport-style transitions). Walking
// through the open front door just continues into the same physical world.
// Screens: title -> story -> explore (with an optional detour to settings
// or the pause menu). World coordinates: grid (x, y) maps directly to
// world (X, Z); Y is vertical (up).
// ---------------------------------------------------------------------------

const state = {
  phase: "title", // "title" | "story" | "settings" | "explore" | "paused"
  flags: {},
  log: [],
  activeNpc: null,
  dialogueNode: "start",
  settings: { showPrompts: true, soundOn: true, shake: true, res: 0, brightness: 1, sens: 1, volume: 1, binds: {} },
  settingsReturnTo: "title", // "title" | "paused" — where the Back button goes
  inventory: {}, // itemId -> true, once picked up
  flashlightOn: false,
  batteryLevel: 100, // 0-100, drains while the flashlight is on
  frontDoorOpen: false,
  doorsOpen: {},
  entity: { mode: "idle", timer: 0, x: 0, z: 0, beat: 0 },
};

const keys = new Set();
let gameplayMs = 0;
const gameplayTimers = [];

function canAdvanceWorld() {
  return (state.phase === "explore" && !state.activeNpc) || state.phase === "breaker";
}
function afterGameplay(callback, ms) {
  gameplayTimers.push({ at: gameplayMs + ms, callback });
  gameplayTimers.sort((a, b) => a.at - b.at);
}
function advanceGameplayClock(dt) {
  gameplayMs += dt * 1000;
  while (canAdvanceWorld() && gameplayTimers.length && gameplayTimers[0].at <= gameplayMs) {
    gameplayTimers.shift().callback();
  }
}

// ---- batteries are rare: only a handful are left in the whole building ----
// Kept: the staff room, John's flat, the cellar arrival, the second floor, one maze dead end, the nest and the finale room.
["radioBatt", "hallBatt", "stairBatt", "deskBatt", "staffBatt2", "f2Batt2", "batteries2", "mzBatt2", "nestBatt2"].forEach((id) => {
  const i = ITEMS.findIndex((it) => it.id === id);
  if (i >= 0) ITEMS.splice(i, 1);
});

const MOVE_SPEED = 2.6; // world units per second
const MOUSE_SENSITIVITY = 0.0022;
const PITCH_LIMIT = 1.3; // radians, keeps the camera from flipping past vertical
const PLAYER_RADIUS = 0.24;
const INTERACT_DIST = 1.15;
const EYE_HEIGHT = 1.5;
const CROUCH_DROP = 0.95; // hold C: the eyes go this much lower
let stamina = 1, exhausted = false, staminaDelay = 0, loudT = 0; // sprint breath, and how loud the last noise was
let crouchK = 0; // 0 standing .. 1 crouched
const WALL_HEIGHT = 3;
const DOOR_OPEN_ANGLE = -Math.PI * 0.5; // a clean right angle: the leaf never swings back into the wall beside it
const DOOR_OPEN_SPEED = 1.9; // radians/second
const DOOR_ROW = Math.floor(FRONT_DOOR.y); // row 6 — everything south of this is "the street"

// Vision range indoors: full range while the flashlight is on and has
// charge, a short oppressive range otherwise — drives real Three.js fog
// distance. Outdoors always uses the dimmer, moonlit street range.
const LIT_RANGE = 12;
const DARK_RANGE = 2.6;
const MOON_RANGE = 42; // how far you can see out on the lit street
// ---- first floor reshaped: a smaller lobby, a hallway four rows deep, and two extra side rooms ----
// (applied to the data from data.js here, so only this file changes)
(function reshapeGroundFloor() {
  const set = (r, c0, c1, v) => { for (let c = c0; c <= c1; c++) MAP[r][c] = v; };
  set(7, 6, 19, 0); set(8, 1, 19, 0); // the hallway grows south, past the old lobby wall
  set(9, 1, 19, 1);                   // the new lobby wall (doors sit in its cells)
  [10, 11, 12].forEach((r) => { MAP[r][11] = 1; MAP[r][15] = 1; MAP[r][19] = 1; }); // lobby ends at col 10; two rooms: cols 12-14 and 16-18
  MAP[GROUND_SERVICE_PASSAGE.r][GROUND_SERVICE_PASSAGE.c] = 0;
  const hd = DOORS.find((d) => d.id === "hallDoor"); if (hd) hd.y = 9.5;
  const el = FIXTURES.find((f) => f.id === "elevator"); if (el) { el.x = 10.5; el.y = 10.0; }
  const ri = HOTSPOTS.findIndex((h) => h.id === "radio"); if (ri >= 0) HOTSPOTS.splice(ri, 1); // no radio any more
  const room = { interactionDistance: 1.4, style: "wood6", frame: "#2a2218", handle: "lever", metal: "#a89a60", openAngle: DOOR_OPEN_ANGLE_F2, creakGain: 0.8 };
  DOORS.push(Object.assign({ id: "room1", x: 13.5, y: 9.5, label: "Try Door", locked: true, keyId: "apt1Key", lockedText: "Locked.", plate: "1", baseColor: "#6b5a46", creak: 1.0, creakTone: 4000, creakStart: 0.02 }, room));
  DOORS.push(Object.assign({ id: "room5", x: 17.5, y: 9.5, label: "Open Door", locked: false, plate: "5", baseColor: "#4c4a42", creak: 0.9, creakTone: 3200, creakStart: 0.04 }, room));
})();

// A single optional cache uses the existing unlocked side room; no progression item moves.
const OPTIONAL_SUPPLIES = { id: "room5_supplies", x: 18.0, z: 11.8, noiseRange: 10 };
HOTSPOTS.push({ id: OPTIONAL_SUPPLIES.id, x: OPTIONAL_SUPPLIES.x, y: OPTIONAL_SUPPLIES.z, label: "Search supply case", loot: [], optionalSupply: true });
let optionalSupplyArt = null, optionalSupplyVisual = null;
function insideOptionalSupplyRoom(x, z) {
  return x > 16 && x < 19 && z >= 10 && z < 13;
}
function addOptionalSupplyCache() {
  optionalSupplyVisual = null;
  if (levelOf(yawObject.position.x) !== 0) return;
  if (!optionalSupplyArt) {
    const label = (mask) => {
      const cv = document.createElement("canvas"); cv.width = 512; cv.height = 256;
      const ctx = cv.getContext("2d"); ctx.fillStyle = "#c4b894"; ctx.fillRect(0, 0, 512, 256);
      ctx.strokeStyle = "#4d4030"; ctx.lineWidth = 10; ctx.strokeRect(10, 10, 492, 236);
      ctx.fillStyle = "#29251d"; ctx.textAlign = "center";
      ctx.font = 'bold 44px "Courier New", monospace'; ctx.fillText(mask ? "SPARE SUPPLIES" : "SUPPLIES TAKEN", 256, 67);
      const cans = ((mask & 2) ? 1 : 0) + ((mask & 4) ? 1 : 0);
      const contents = [(mask & 1) ? "BATTERY" : "", cans ? cans + (cans === 1 ? " CAN" : " CANS") : ""].filter(Boolean).join(" + ") || "EMPTY";
      ctx.font = 'bold 34px "Courier New", monospace'; ctx.fillText(contents, 256, 132);
      ctx.font = '26px "Courier New", monospace'; ctx.fillText("OPTIONAL - NOISY LATCH", 256, 195);
      const texture = new THREE.CanvasTexture(cv);
      return new THREE.MeshStandardMaterial({ map: texture, roughness: 0.95 });
    };
    optionalSupplyArt = {
      box: new THREE.BoxGeometry(1, 1, 1), plane: new THREE.PlaneGeometry(1, 1), tin: new THREE.CylinderGeometry(1, 1, 1, 10),
      metal: new THREE.MeshStandardMaterial({ color: 0x5d655c, roughness: 0.85, metalness: 0.25 }),
      dark: new THREE.MeshStandardMaterial({ color: 0x232622, roughness: 0.95 }),
      silver: new THREE.MeshStandardMaterial({ color: 0x93958a, roughness: 0.55, metalness: 0.6 }),
      red: new THREE.MeshStandardMaterial({ color: 0x68382b, roughness: 0.9 }), labels: {}, makeLabel: label,
    };
  }
  const a = optionalSupplyArt, group = new THREE.Group(), cabinet = new THREE.Group();
  cabinet.position.set(18.82, 0.95, 11.8); cabinet.rotation.y = -Math.PI / 2; group.add(cabinet);
  const box = (w, h, d, x, y, z, material, parent = cabinet) => {
    const mesh = new THREE.Mesh(a.box, material); mesh.scale.set(w, h, d); mesh.position.set(x, y, z); parent.add(mesh); return mesh;
  };
  box(0.76, 0.44, 0.035, 0, 0, -0.12, a.dark);
  [-1, 1].forEach(side => box(0.035, 0.44, 0.28, side * 0.38, 0, 0, a.metal));
  [-1, 1].forEach(side => box(0.76, 0.035, 0.28, 0, side * 0.22, 0, a.metal));
  const lid = new THREE.Group(); lid.position.set(0, 0.22, 0.15); cabinet.add(lid);
  box(0.76, 0.44, 0.025, 0, -0.22, 0, a.metal, lid);
  box(0.06, 0.12, 0.035, 0, -0.4, 0.035, a.silver, lid);
  const mask = optionalSupplyMask(), label = a.labels[mask] || (a.labels[mask] = a.makeLabel(mask));
  const face = new THREE.Mesh(a.plane, label); face.scale.set(0.64, 0.32, 1); face.position.set(0, -0.19, 0.015); lid.add(face);
  const contents = new THREE.Group(); cabinet.add(contents);
  const battery = new THREE.Group(); contents.add(battery); battery.position.set(-0.22, -0.1, 0); battery.visible = !!(mask & 1);
  box(0.09, 0.19, 0.08, 0, 0, 0, a.dark, battery);
  box(0.07, 0.07, 0.085, 0, 0.07, 0, a.red, battery);
  const slots = { battery };
  for (const [i, x] of [0.02, 0.22].entries()) {
    const tin = new THREE.Mesh(a.tin, a.silver); tin.scale.set(0.065, 0.16, 0.065); tin.position.set(x, -0.12, 0); contents.add(tin); tin.visible = !!(mask & (2 << i)); slots["can" + i] = tin;
  }
  const sign = new THREE.Mesh(a.plane, label); sign.scale.set(0.95, 0.475, 1); sign.position.set(18.48, 1.6, 8.985); sign.rotation.y = Math.PI; group.add(sign);
  group.traverse(o => { o.userData.optionalSupply = true; });
  worldGroup.add(group); lootMeshes[OPTIONAL_SUPPLIES.id] = contents;
  optionalSupplyVisual = { group, lid, contents, slots, face, sign };
  lid.rotation.x = (state.flags.furnitureOpen || {})[OPTIONAL_SUPPLIES.id] ? -2.2 : 0;
}
function updateOptionalSupplies(dt) {
  if (state.phase !== "explore" || state.transition || state.activeNpc || state.flags.tut === "open") return;
  const p = yawObject.position;
  if (levelOf(p.x) !== 0) return;
  const searched = !!(state.flags.looted || {})[OPTIONAL_SUPPLIES.id];
  if (optionalSupplyVisual) {
    optionalSupplyVisual.lid.rotation.x = (state.flags.furnitureOpen || {})[OPTIONAL_SUPPLIES.id] ? -2.2 : 0;
  }
  const risk = state.flags.supplyRisk || (state.flags.supplyRisk = { cooldown: 0 });
  risk.cooldown = Math.max(0, risk.cooldown - dt);
  if (searched || state.hiding || risk.cooldown > 0 || state.flags.powerOn) return;
  const e = state.entity, distance = Math.hypot(e.x - p.x, e.z - p.z);
  if (e.mode !== "active" || e.level !== 0 || Math.hypot(p.x - 17.5, p.z - 9.5) > 3.2 || distance > 8) return;
  // Reinforce a real nearby threat at its actual location. Never spawn or relocate an enemy for supplies.
  playCreatureStep(e.x, e.z); playCreatureBreath(e.x, e.z, Math.max(0, 1 - distance / 8));
  if (state.settings.showPrompts && !hintBusy()) showMessage("Heavy footsteps nearby. The supply latch looks noisy.");
  risk.cooldown = 7;
}

const ELEVATOR = FIXTURES.find((f) => f.id === "elevator");
const FACADE_H = 9; // the street-facing walls are three storeys tall

// Fog is decided by where a surface IS, not where the camera stands: anything
// inside the building (south edge z < 13.02, below the ceiling) fades at the
// short indoor range, everything else at the street range. So the lobby is
// already dark when you look in through the open door from outside.
(function patchFogChunks() {
  const SC = THREE.ShaderChunk;
  if (!SC || !SC.fog_fragment) return;
  const swap = (name, from, to) => {
    if (SC[name].indexOf(from) !== -1) SC[name] = SC[name].replace(from, to);
  };
  swap("fog_pars_vertex", "varying float vFogDepth;", "varying float vFogDepth;\n\tvarying vec3 vFogWorld;");
  swap("fog_vertex", "vFogDepth = - mvPosition.z;", "vFogDepth = - mvPosition.z;\n\tvFogWorld = ( inverse( viewMatrix ) * mvPosition ).xyz;");
  swap("fog_pars_fragment", "varying float vFogDepth;", "varying float vFogDepth;\n\tvarying vec3 vFogWorld;");
  swap(
    "fog_fragment",
    "float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );",
    "float fogFarHere = ( vFogWorld.z < 13.02 && vFogWorld.y < 6.5 ) ? fogFar : " + MOON_RANGE.toFixed(1) + ";\n\t\tfloat fogFactor = smoothstep( fogNear, fogFarHere, vFogDepth );"
  );
})();

// Battery drains fully after this many seconds of continuous use.
const BATTERY_LIFE_SECONDS = 140;
const BATTERY_DRAIN_RATE = 100 / BATTERY_LIFE_SECONDS;

function hasFlashlightOn() {
  return !!(!state.hiding && state.flags.capturePhase !== "bound" && state.inventory.flashlight && state.held === "flashlight" && state.batteryLevel > 0 && state.flashlightOn);
}

// With the breaker on, the ground floor (lobby, hall, apartments, stairwell, staff room) is lit by ceiling fluorescents.
function inApt2(x, z) {
  return x >= 5 && x < 8 && z < 4.05;
}
function groundLit() {
  const p = yawObject.position;
  if (levelOf(p.x) !== 0) return false;
  if (inStorageRoom(p.x, p.z)) return true;
  if (inApt2(p.x, p.z)) return !!state.flags.powerOn; // room lighting follows main power
  return !state.flags.lobbyDead && p.x < 11 && p.z >= 10 && p.z < DOOR_ROW; // the lobby (until its lights die); everything else is dark
}

function currentLightRange() {
  if (state.flags.finale && yawObject.position.x >= 49 && yawObject.position.z >= 14) return 14;
  if (levelOf(yawObject.position.x) === 2 && yawObject.position.z < 13 && !hasFlashlightOn()) return 5.2;
  if (hasFlashlightOn() || groundLit()) return LIT_RANGE;
  if (inApt2(yawObject.position.x, yawObject.position.z)) return 4.6; // moonlight through the window
  // the flickering STAFF sign lights the lobby just enough to see the desk and the way to it
  const nearSign = Math.hypot(yawObject.position.x - 3.5, yawObject.position.z - 8.4) < 10 && yawObject.position.z > 8 && yawObject.position.x < 21;
  return nearSign ? 5.2 : DARK_RANGE;
}

function isOutside() {
  return yawObject.position.z >= DOOR_ROW && yawObject.position.x < 21;
}

// ---- audio (procedural, Web Audio) --------------------------------------------

let audioCtx = null;
let masterGain = null;
var caughtAnim = null; // (var: resetRun can run before the rest of the file has)
let ambientGains = [];
let muffleLp = null, muffleGain = null, dryBus = null, lastMuffle = false; // hiding muffles the world; your own breath and heartbeat stay dry
let worldAudioBus = null, readerAudioBus = null, audioRunning = null;
let footstepTimer = 0;
let noiseBuf = null;
let lockedDoorBuffer = null; // the recorded locked-door rattle
let stingBuffers = [];
let stepsBuffer = null; // sprite: 4 surfaces (tile, wood, carpet, concrete) x 4 variants, 0.6 s each
let voiceBuffer = null; // sprite of Maria's breaths: gasp, gasp2, exhale, whimper, pant, hold (1.4 s each)
const voiceOverrides = {};
let bedBuffer = null, bedSrc = null, bedGain = null, bedLp = null;
let doorCreakBuffer = null; // the recorded creak, loaded after the first click

function initAudio() {
  if (audioCtx) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  try {
    audioCtx = new AC();
  } catch (e) {
    return; // audio is optional even if the browser refuses to open an audio device
  }
  try {
    // one master gain in front of everything, so the volume slider covers every sound
    masterGain = audioCtx.createGain();
    masterGain.gain.value = state.settings.volume;
    const realDest = audioCtx.destination;
    worldAudioBus = audioCtx.createGain();
    worldAudioBus.gain.value = 0;
    worldAudioBus.connect(realDest);
    readerAudioBus = audioCtx.createGain();
    readerAudioBus.gain.value = state.settings.volume;
    readerAudioBus.connect(realDest);
    muffleLp = audioCtx.createBiquadFilter(); muffleLp.type = "lowpass"; muffleLp.frequency.value = 22000; muffleLp.Q.value = 0.5;
    muffleGain = audioCtx.createGain(); muffleGain.gain.value = 1;
    masterGain.connect(muffleLp); muffleLp.connect(muffleGain); muffleGain.connect(worldAudioBus);
    dryBus = audioCtx.createGain(); dryBus.gain.value = state.settings.volume; dryBus.connect(worldAudioBus);
    Object.defineProperty(audioCtx, "destination", { value: masterGain, configurable: true });
  } catch (e) {}
  noiseBuf = audioCtx.createBuffer(1, Math.floor(audioCtx.sampleRate * 0.1), audioCtx.sampleRate);
  const d = noiseBuf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length);
  [54, 55.7].forEach((f) => {
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = "sine";
    o.frequency.value = f;
    g.gain.value = 0;
    o.connect(g).connect(audioCtx.destination);
    o.start();
    ambientGains.push(g);
  });
  // Tension music: a low dissonant drone that rises in volume and pitch as the thing gets close,
  // with a thin shriek that only appears when it's right on top of you.
  const tlp = audioCtx.createBiquadFilter();
  tlp.type = "lowpass";
  tlp.frequency.value = 250;
  const tg = audioCtx.createGain();
  tg.gain.value = 0;
  tlp.connect(tg).connect(audioCtx.destination);
  const tOscs = [[55, "sawtooth"], [58.6, "sawtooth"], [110.9, "triangle"], [164.8, "sawtooth"]].map(([f, type]) => {
    const o = audioCtx.createOscillator();
    o.type = type;
    o.frequency.value = f;
    o.connect(tlp);
    o.start();
    return o;
  });
  const hi = audioCtx.createOscillator();
  hi.type = "sine";
  hi.frequency.value = 1180;
  const hg = audioCtx.createGain();
  hg.gain.value = 0;
  const vib = audioCtx.createOscillator();
  vib.frequency.value = 6.5;
  const vibDepth = audioCtx.createGain();
  vibDepth.gain.value = 35;
  vib.connect(vibDepth).connect(hi.frequency);
  hi.connect(hg).connect(audioCtx.destination);
  hi.start();
  vib.start();
  tensionNodes = { tg, tlp, tOscs, hi, hg };
  ambientOn = null;
  // The recorded door creak. If it can't load (e.g. opened as a plain file), the
  // synthesized creak below is used instead.
  if (typeof fetch === "function") {
    fetch("audio/door-creak.mp3")
      .then((r) => r.arrayBuffer())
      .then((buf) => audioCtx.decodeAudioData(buf))
      .then((decoded) => {
        doorCreakBuffer = decoded;
      })
      .catch(() => {});
    const load = (url, cb) =>
      fetch(url).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject())).then((b) => audioCtx.decodeAudioData(b)).then(cb).catch(() => {});
    for (let i = 1; i <= 4; i++) load("audio/sting-" + i + ".mp3", (d) => { stingBuffers[i - 1] = d; });
    load("audio/steps.mp3", (d) => { stepsBuffer = d; });
    load("audio/maria.mp3", (d) => { voiceBuffer = d; });
    load("audio/ambient-bed.mp3", (d) => { bedBuffer = d; ambientOn = null; syncAmbient(); });
    // real recordings win if you drop them in audio/voice/ and set window.MARIA_VOICE_FILES = true in index.html (gasp, gasp2, exhale, whimper, pant, hold)
    if (window.MARIA_VOICE_FILES) ["gasp", "gasp2", "exhale", "whimper", "pant", "hold"].forEach((id) => load("audio/voice/" + id + ".mp3", (d) => { voiceOverrides[id] = d; }));
    fetch("audio/locked-door.mp3")
      .then((r) => r.arrayBuffer())
      .then((buf) => audioCtx.decodeAudioData(buf))
      .then((decoded) => {
        lockedDoorBuffer = decoded;
      })
      .catch(() => {});
  }
}

function setSoundEnabled(on) {
  state.settings.soundOn = on;
  syncGameAudio();
  syncAmbient();
}

function syncGameAudio() {
  if (!audioCtx || audioCtx.state === "closed") return;
  const gameAudio = state.settings.soundOn && (canAdvanceWorld() || state.phase === "caught" || state.phase === "elevride");
  if (worldAudioBus) worldAudioBus.gain.value = gameAudio ? 1 : 0;
  const shouldRun = !!(gameAudio || state.settings.soundOn &&
    (state.phase === "story" || (state.phase === "reading" && tapeRun)));
  if (audioRunning === shouldRun) return;
  audioRunning = shouldRun;
  const pending = shouldRun ? audioCtx.resume() : audioCtx.suspend();
  pending.catch(() => {});
}

// The background hum only plays while you're actually exploring — silent on the
// title, pause, inventory, reading and caught screens.
let ambientOn = null;
let tensionNodes = null;

function applyTension(level) {
  if (!tensionNodes) return;
  const want = state.settings.soundOn && (state.phase === "explore" || state.phase === "breaker") ? level : 0;
  const t = audioCtx.currentTime;
  const { tg, tlp, tOscs, hg } = tensionNodes;
  tg.gain.setTargetAtTime(want * want * 0.13, t, 0.2);
  tlp.frequency.setTargetAtTime(220 + want * 2400, t, 0.2);
  tOscs[3].frequency.setTargetAtTime(164.8 * (1 + want * 0.6), t, 0.3);
  tOscs[1].frequency.setTargetAtTime(58.6 + want * 6, t, 0.3);
  hg.gain.setTargetAtTime(Math.pow(Math.max(0, want - 0.6) / 0.4, 2) * 0.035, t, 0.15);
}

function playVanish() {
  if (!audioReady()) return;
  const t = audioCtx.currentTime;
  const o = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  o.type = "sawtooth";
  o.frequency.setValueAtTime(720, t);
  o.frequency.exponentialRampToValueAtTime(70, t + 0.7);
  g.gain.setValueAtTime(0.09, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.75);
  o.connect(g).connect(audioCtx.destination);
  o.start(t);
  o.stop(t + 0.8);
}
function syncAmbient() {
  const want = state.settings.soundOn && state.phase === "explore";
  if (want === ambientOn) return;
  ambientOn = want;
  ambientGains.forEach((g) => (g.gain.value = want ? (bedBuffer ? 0.008 : 0.018) : 0));
  if (bedBuffer && audioCtx && !bedSrc) {
    bedSrc = audioCtx.createBufferSource();
    bedSrc.buffer = bedBuffer;
    bedSrc.loop = true;
    bedLp = audioCtx.createBiquadFilter();
    bedLp.type = "lowpass";
    bedLp.frequency.value = 3000;
    bedGain = audioCtx.createGain();
    bedGain.gain.value = 0;
    bedSrc.connect(bedLp).connect(bedGain).connect(audioCtx.destination);
    bedSrc.start();
  }
  if (bedGain) bedGain.gain.setTargetAtTime(want ? 0.5 : 0, audioCtx.currentTime, 0.8);
}
// the bed gets darker and duller the deeper you go
function updateBed() {
  if (!bedLp) return;
  const lv = levelOf(yawObject.position.x);
  bedLp.frequency.setTargetAtTime(lv === 2 ? 700 : lv === 1 ? 1800 : 3200, audioCtx.currentTime, 1.5);
}

function surfaceAt(x, z) {
  const lv = levelOf(x);
  if (lv === 2) return z >= 14 ? 1 : 3;
  if (lv === 0) {
    if (z >= 10) return x >= 16 && x < 19 ? 2 : x >= 12 && x < 15 ? 1 : 0; // lobby tile; the two side rooms are carpet / boards
    if (z < 5) return x >= 9 && x < 13 ? 2 : 1;
    return x >= 6 && z >= 6.5 && z < 7.5 ? 2 : 1; // hallway: boards with a runner down the middle
  }
  if (z >= 5 && z < 8) return z >= 5.5 && z < 6.5 ? 2 : 1;
  const r = typeof F2_ROOMS !== "undefined" && F2_ROOMS.find((q) => x >= q.c0 && x < q.c0 + q.w);
  const k = (r && r.floor) || "";
  return /carpet|runner/.test(k) ? 2 : /tile/.test(k) ? 0 : 1;
}

// Maria: breaths, gasps, a whimper. Real recordings in audio/voice/ replace the synthesized ones.
let voiceCool = 0;
function playVoice(id, gain, cool) {
  if (!audioReady()) return;
  const now = audioCtx.currentTime;
  if (now < voiceCool) return;
  const ids = ["gasp", "gasp2", "exhale", "whimper", "pant", "hold"];
  const buf = voiceOverrides[id];
  const src = audioCtx.createBufferSource();
  const g = audioCtx.createGain();
  g.gain.value = gain || 0.8;
  if (buf) src.buffer = buf;
  else if (voiceBuffer) {
    const i = ids.indexOf(id);
    if (i < 0) return;
    src.buffer = voiceBuffer;
    src.connect(g).connect(audioCtx.destination);
    src.start(now, i * 1.4, 1.35);
    voiceCool = now + (cool || 2.5);
    return;
  } else return;
  src.connect(g).connect(audioCtx.destination);
  src.start(now);
  voiceCool = now + (cool || 2.5);
}

function audioReady(forTape = false) {
  if (!audioCtx || !state.settings.soundOn) return false;
  if (forTape ? state.phase !== "reading" : !canAdvanceWorld() && state.phase !== "caught" && state.phase !== "elevride") return false;
  if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
  return true;
}

const FOOTSTEP_VOL = 0.6; // lower = quieter footsteps (1 = the old level)
// ---- placed sound: the creature's own steps and breath, panned left/right and dulled by distance and walls ----
function applyHideMuffle(on) {
  if (!audioCtx || !muffleLp || on === lastMuffle) return;
  lastMuffle = on;
  const t = audioCtx.currentTime;
  muffleLp.frequency.setTargetAtTime(on ? 650 : 22000, t, 0.12); // in a locker the building sounds like it is behind a wall
  muffleGain.gain.setTargetAtTime(on ? 0.78 : 1, t, 0.15);
}
function dryOut() { return dryBus || audioCtx.destination; }
function spatialNode(x, z, vol) {
  const p = yawObject.position, dx = x - p.x, dz = z - p.z, d = Math.max(0.6, Math.hypot(dx, dz)), yw = yawObject.rotation.y;
  const g = audioCtx.createGain(); g.gain.value = vol / (1 + d * 0.38);
  const lp = audioCtx.createBiquadFilter(); lp.type = "lowpass";
  lp.frequency.value = Math.max(320, (hasLineOfSight(p.x, p.z, x, z) ? 5200 : 700) / (1 + d * 0.1));
  lp.connect(g);
  if (audioCtx.createStereoPanner) {
    const pn = audioCtx.createStereoPanner();
    pn.pan.value = Math.max(-0.9, Math.min(0.9, (dx * Math.cos(yw) - dz * Math.sin(yw)) / d));
    g.connect(pn); pn.connect(audioCtx.destination);
  } else g.connect(audioCtx.destination);
  return lp;
}
// a heavy, wet footfall with a drag of claws: nothing like your own steps
function playCreatureStep(x, z) {
  if (!audioReady()) return;
  const t = audioCtx.currentTime, out = spatialNode(x, z, 1.0);
  const o = audioCtx.createOscillator(), og = audioCtx.createGain();
  o.type = "sine"; o.frequency.setValueAtTime(82, t); o.frequency.exponentialRampToValueAtTime(36, t + 0.2);
  og.gain.setValueAtTime(0.0001, t); og.gain.linearRampToValueAtTime(0.7, t + 0.012); og.gain.exponentialRampToValueAtTime(0.0001, t + 0.26);
  o.connect(og).connect(out); o.start(t); o.stop(t + 0.3);
  [[600, 0.9, 0.0, 0.1, 0.22], [2400, 0.6, 0.09, 0.3, 0.07]].forEach(([f, q, off, dur, peak]) => { // the wet slap, then the scrape
    const n = audioCtx.createBufferSource(), bp = audioCtx.createBiquadFilter(), g = audioCtx.createGain();
    n.buffer = noiseBuf; n.loop = true; bp.type = "bandpass"; bp.frequency.value = f * (0.9 + Math.random() * 0.2); bp.Q.value = q;
    g.gain.setValueAtTime(0.0001, t + off); g.gain.linearRampToValueAtTime(peak, t + off + 0.015); g.gain.exponentialRampToValueAtTime(0.0001, t + off + dur);
    n.connect(bp).connect(g).connect(out); n.start(t + off); n.stop(t + off + dur + 0.05);
  });
}
function playHumanStep(x, z, volume = 1) {
  if (!audioReady()) return;
  const t = audioCtx.currentTime, out = spatialNode(x, z, volume);
  const heel = audioCtx.createOscillator(), heelGain = audioCtx.createGain();
  heel.frequency.setValueAtTime(105, t);
  heel.frequency.exponentialRampToValueAtTime(46, t + 0.14);
  heelGain.gain.setValueAtTime(0.26, t);
  heelGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
  heel.connect(heelGain).connect(out);
  heel.start(t);
  heel.stop(t + 0.17);
  const sole = audioCtx.createBufferSource(), filter = audioCtx.createBiquadFilter(), soleGain = audioCtx.createGain();
  sole.buffer = noiseBuf;
  sole.loop = true;
  filter.type = "bandpass";
  filter.frequency.value = 1350;
  soleGain.gain.setValueAtTime(0.0001, t);
  soleGain.gain.linearRampToValueAtTime(0.15, t + 0.054);
  soleGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
  sole.connect(filter).connect(soleGain).connect(out);
  sole.start(t);
  sole.stop(t + 0.17);
}
// a wet rasp with a low rattle under it; louder the closer it is
function playCreatureBreath(x, z, near) {
  if (!audioReady()) return;
  const t = audioCtx.currentTime, out = spatialNode(x, z, 0.5 + near * 0.6);
  const n = audioCtx.createBufferSource(), bp = audioCtx.createBiquadFilter(), g = audioCtx.createGain();
  n.buffer = noiseBuf; n.loop = true; bp.type = "bandpass"; bp.Q.value = 1.6;
  bp.frequency.setValueAtTime(420, t); bp.frequency.linearRampToValueAtTime(950, t + 0.55); bp.frequency.linearRampToValueAtTime(380, t + 1.3);
  g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(0.3, t + 0.5); g.gain.linearRampToValueAtTime(0.0001, t + 0.7);
  g.gain.linearRampToValueAtTime(0.2, t + 0.95); g.gain.linearRampToValueAtTime(0.0001, t + 1.35); // in... and out
  n.connect(bp).connect(g).connect(out); n.start(t); n.stop(t + 1.4);
  const r = audioCtx.createOscillator(), rg = audioCtx.createGain(), tr = audioCtx.createOscillator(), trg = audioCtx.createGain();
  r.type = "sawtooth"; r.frequency.value = 48 + Math.random() * 10; tr.frequency.value = 17; trg.gain.value = 0.5; tr.connect(trg).connect(rg.gain);
  rg.gain.setValueAtTime(0.0001, t); rg.gain.linearRampToValueAtTime(0.07, t + 0.6); rg.gain.linearRampToValueAtTime(0.0001, t + 1.3);
  r.connect(rg).connect(out); r.start(t); tr.start(t); r.stop(t + 1.4); tr.stop(t + 1.4);
}
// your own breathing inside the locker: close and dry, quickening as the held breath runs out
function playHideBreath(intense) {
  if (!audioReady()) return;
  const t = audioCtx.currentTime, n = audioCtx.createBufferSource(), bp = audioCtx.createBiquadFilter(), g = audioCtx.createGain();
  n.buffer = noiseBuf; n.loop = true; bp.type = "bandpass"; bp.Q.value = 0.9;
  bp.frequency.setValueAtTime(520, t); bp.frequency.linearRampToValueAtTime(880, t + 0.7); bp.frequency.linearRampToValueAtTime(480, t + 1.6);
  const peak = 0.05 + 0.1 * intense;
  g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(peak, t + 0.7); g.gain.linearRampToValueAtTime(0.0001, t + 0.95);
  g.gain.linearRampToValueAtTime(peak * 0.7, t + 1.25); g.gain.linearRampToValueAtTime(0.0001, t + 1.7);
  n.connect(bp).connect(g).connect(dryOut()); n.start(t); n.stop(t + 1.75);
}
function playFootstep(quiet) {
  if (!audioReady()) return;
  if (stepsBuffer) {
    const p = yawObject.position;
    const surf = surfaceAt(p.x, p.z);
    const src = audioCtx.createBufferSource();
    src.buffer = stepsBuffer;
    src.playbackRate.value = 0.94 + Math.random() * 0.12;
    const g = audioCtx.createGain();
    g.gain.value = (quiet ? 0.28 : 0.6) * FOOTSTEP_VOL * (0.85 + Math.random() * 0.3);
    src.connect(g).connect(audioCtx.destination);
    src.start(audioCtx.currentTime, (surf * 4 + Math.floor(Math.random() * 4)) * 0.6 + 0.01, 0.58);
    return;
  }
  const surf = surfaceAt(yawObject.position.x, yawObject.position.z); // 0 tile, 1 boards/concrete, 2 carpet, 3 wet cellar
  const P = [[1100, 0.17, 0.09, 1.6], [480, 0.13, 0.12, 1.0], [210, 0.07, 0.2, 0.7], [380, 0.12, 0.15, 1.1]][surf] || [400, 0.12, 0.12, 1];
  const t = audioCtx.currentTime;
  const src = audioCtx.createBufferSource();
  src.buffer = noiseBuf;
  const lp = audioCtx.createBiquadFilter();
  lp.type = "lowpass";
  lp.frequency.value = P[0] * (0.85 + Math.random() * 0.3);
  lp.Q.value = P[3];
  const g = audioCtx.createGain();
  const a = P[1] * (quiet ? 0.5 : 1) * FOOTSTEP_VOL * (0.85 + Math.random() * 0.3);
  g.gain.setValueAtTime(a, t); g.gain.exponentialRampToValueAtTime(0.001, t + P[2]);
  src.connect(lp).connect(g).connect(audioCtx.destination);
  src.start(t); src.stop(t + P[2] + 0.05);
  if (surf === 3) { // a wet slap on the cellar floor
    const s2 = audioCtx.createBufferSource(), hp = audioCtx.createBiquadFilter(), g2 = audioCtx.createGain();
    s2.buffer = noiseBuf; hp.type = "highpass"; hp.frequency.value = 2500;
    g2.gain.setValueAtTime(a * 0.35, t + 0.03); g2.gain.exponentialRampToValueAtTime(0.001, t + 0.1);
    s2.connect(hp).connect(g2).connect(audioCtx.destination); s2.start(t + 0.03); s2.stop(t + 0.12);
  }
}

// A slow, rusty hinge: two sawtooth voices pushed through a resonant filter
// that sweeps as the door turns, chopped by a fast stick-slip pulse, with a
// latch click at the start and a soft thud when it comes to rest.
function playDoorLayers(cfg) {
  const k = cfg.creakGain || 1, t = audioCtx.currentTime, out = audioCtx.destination;
  const tick = (at, f, dur, peak, hpf) => { // a short metal click
    const n = audioCtx.createBufferSource(), hp = audioCtx.createBiquadFilter(), g = audioCtx.createGain();
    n.buffer = noiseBuf; n.loop = true; hp.type = "highpass"; hp.frequency.value = hpf;
    g.gain.setValueAtTime(peak * k, at); g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    n.connect(hp).connect(g).connect(out); n.start(at); n.stop(at + dur + 0.02);
    const o = audioCtx.createOscillator(), og = audioCtx.createGain();
    o.type = "square"; o.frequency.setValueAtTime(f, at); o.frequency.exponentialRampToValueAtTime(f * 0.6, at + dur);
    og.gain.setValueAtTime(0.05 * k, at); og.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    o.connect(og).connect(out); o.start(at); o.stop(at + dur + 0.02);
  };
  if (cfg.closing) { // shutting: the leaf swings home, meets the frame with a firm thud, and the latch clicks in
    const ct = t + 1.3 / Math.max(0.6, Math.min(1.4, cfg.creak || 1)), co = audioCtx.createOscillator(), cg = audioCtx.createGain();
    co.type = "sine"; co.frequency.setValueAtTime(95, ct); co.frequency.exponentialRampToValueAtTime(38, ct + 0.22);
    cg.gain.setValueAtTime(0.0001, ct); cg.gain.linearRampToValueAtTime(0.4 * k, ct + 0.01); cg.gain.exponentialRampToValueAtTime(0.0001, ct + 0.3);
    co.connect(cg).connect(out); co.start(ct); co.stop(ct + 0.34);
    tick(ct, 800, 0.1, 0.18, 700); tick(ct + 0.06, 1900, 0.035, 0.14, 2600);
    return;
  }
  tick(t, 1900, 0.035, 0.16, 2600); tick(t + 0.055, 1100, 0.05, 0.12, 1800); // the latch lets go: tk... tk
  const at = t + 0.85 / Math.max(0.6, Math.min(1.4, cfg.creak || 1)); // the leaf meets its stop: a soft wooden bump and a rattle in the frame
  const o = audioCtx.createOscillator(), g = audioCtx.createGain();
  o.type = "sine"; o.frequency.setValueAtTime(105, at); o.frequency.exponentialRampToValueAtTime(42, at + 0.2);
  g.gain.setValueAtTime(0.0001, at); g.gain.linearRampToValueAtTime(0.26 * k, at + 0.012); g.gain.exponentialRampToValueAtTime(0.0001, at + 0.28);
  o.connect(g).connect(out); o.start(at); o.stop(at + 0.32);
  tick(at + 0.02, 700, 0.14, 0.05, 900);
}
function playDoorCreak(door) {
  loudT = Math.max(loudT, 0.9);
  if (!audioReady()) return;
  const cfg = typeof door === "number" ? { creak: door } : door || {};
  if (!cfg.noLayers) try { playDoorLayers(cfg); } catch (e) {}
  if (doorCreakBuffer) {
    // Same recording for every door, but each door shifts its speed (heavier
    // doors slower and lower), darkens or brightens it, changes its loudness and
    // starts a little way in, plus a tiny random drift so no two opens match.
    const src = audioCtx.createBufferSource();
    src.buffer = doorCreakBuffer;
    src.playbackRate.value = Math.max(0.6, Math.min(1.4, (cfg.creak || 1) * (0.97 + Math.random() * 0.06)));
    const tone = audioCtx.createBiquadFilter();
    tone.type = "lowpass";
    tone.frequency.value = cfg.creakTone || 8000;
    tone.Q.value = 0.7;
    const level = audioCtx.createGain();
    level.gain.value = 0.7 * (cfg.creakGain || 1);
    src.connect(tone).connect(level).connect(audioCtx.destination);
    src.start(audioCtx.currentTime, cfg.creakStart || 0);
    return;
  }
  const pitch = cfg.creak || 1;
  const t = audioCtx.currentTime;
  const dur = 1.2 + Math.random() * 0.4;
  const master = audioCtx.createGain();
  master.gain.setValueAtTime(0.0001, t);
  master.gain.linearRampToValueAtTime(0.5, t + 0.12);
  master.gain.setValueAtTime(0.5, t + dur * 0.7);
  master.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  master.connect(audioCtx.destination);

  const bp = audioCtx.createBiquadFilter();
  bp.type = "bandpass";
  bp.Q.value = 6;
  bp.frequency.setValueAtTime(420 * pitch, t);
  bp.frequency.linearRampToValueAtTime(980 * pitch, t + dur * 0.55);
  bp.frequency.linearRampToValueAtTime(560 * pitch, t + dur);

  const am = audioCtx.createGain();
  am.gain.value = 0.45;
  const lfo = audioCtx.createOscillator();
  lfo.type = "sawtooth";
  lfo.frequency.setValueAtTime(24, t);
  lfo.frequency.linearRampToValueAtTime(41, t + dur * 0.6);
  lfo.frequency.linearRampToValueAtTime(19, t + dur);
  const lfoDepth = audioCtx.createGain();
  lfoDepth.gain.value = 0.45;
  lfo.connect(lfoDepth).connect(am.gain);
  lfo.start(t);
  lfo.stop(t + dur + 0.05);

  [1, 1.51].forEach((mult) => {
    const o = audioCtx.createOscillator();
    o.type = "sawtooth";
    const f0 = 118 * pitch * mult;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.linearRampToValueAtTime(f0 * 1.5, t + dur * 0.5);
    o.frequency.linearRampToValueAtTime(f0 * 1.1, t + dur);
    o.connect(am);
    o.start(t);
    o.stop(t + dur + 0.05);
  });
  am.connect(bp).connect(master);

  const click = audioCtx.createBufferSource();
  click.buffer = noiseBuf;
  const hp = audioCtx.createBiquadFilter();
  hp.type = "highpass";
  hp.frequency.value = 1500;
  const cg = audioCtx.createGain();
  cg.gain.value = 0.12;
  click.connect(hp).connect(cg).connect(audioCtx.destination);
  click.start(t);

  const thud = audioCtx.createBufferSource();
  thud.buffer = noiseBuf;
  const lp = audioCtx.createBiquadFilter();
  lp.type = "lowpass";
  lp.frequency.value = 140;
  const tg = audioCtx.createGain();
  tg.gain.value = 0.18;
  thud.connect(lp).connect(tg).connect(audioCtx.destination);
  thud.start(t + dur * 0.95);
}

let doorShake = 0; // a tiny camera jolt while a locked handle rattles
function playClick() {
  if (!audioReady()) return;
  const t = audioCtx.currentTime;
  const o = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  o.type = "square";
  o.frequency.value = 900;
  g.gain.setValueAtTime(0.05, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.04);
  o.connect(g).connect(audioCtx.destination);
  o.start(t);
  o.stop(t + 0.05);
}

function playHeartbeat(strength) {
  if (!audioReady()) return;
  const t = audioCtx.currentTime;
  [0, 0.17].forEach((off, i) => {
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = "sine";
    o.frequency.setValueAtTime(95, t + off);
    o.frequency.exponentialRampToValueAtTime(55, t + off + 0.14);
    const peak = (0.12 + 0.18 * strength) * (i ? 0.7 : 1);
    g.gain.setValueAtTime(0.0001, t + off);
    g.gain.linearRampToValueAtTime(peak, t + off + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + off + 0.16);
    o.connect(g).connect(dryOut());
    o.start(t + off);
    o.stop(t + off + 0.2);
  });
}

let stingIdx = 0;
function playSting(which) {
  if (!audioReady()) return;
  const sb = stingBuffers.filter(Boolean);
  if (sb.length) {
    const i = which != null ? which % sb.length : stingIdx++ % sb.length;
    const src = audioCtx.createBufferSource();
    const g = audioCtx.createGain();
    src.buffer = sb[i];
    g.gain.value = 0.8;
    src.connect(g).connect(audioCtx.destination);
    src.start();
    return;
  }
  const t = audioCtx.currentTime;
  const o = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  o.type = "sawtooth";
  o.frequency.setValueAtTime(120, t);
  o.frequency.exponentialRampToValueAtTime(35, t + 0.9);
  g.gain.setValueAtTime(0.25, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
  o.connect(g).connect(audioCtx.destination);
  o.start(t);
  o.stop(t + 0.95);
  const n = audioCtx.createBufferSource();
  const ng = audioCtx.createGain();
  n.buffer = noiseBuf;
  n.loop = true;
  ng.gain.setValueAtTime(0.15, t);
  ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
  n.connect(ng).connect(audioCtx.destination);
  n.start(t);
  n.stop(t + 0.65);
}

function playWhoosh() {
  if (!audioReady()) return;
  const t = audioCtx.currentTime;
  const n = audioCtx.createBufferSource();
  n.buffer = noiseBuf;
  n.loop = true;
  const bp = audioCtx.createBiquadFilter();
  bp.type = "bandpass";
  bp.Q.value = 1.2;
  bp.frequency.setValueAtTime(2600, t);
  bp.frequency.exponentialRampToValueAtTime(420, t + 0.28);
  const g = audioCtx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.32, t + 0.06);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
  n.connect(bp).connect(g).connect(audioCtx.destination);
  n.start(t);
  n.stop(t + 0.32);
}
function playWoodCrack() {
  if (!audioReady()) return;
  const t = audioCtx.currentTime;
  const n = audioCtx.createBufferSource();
  n.buffer = noiseBuf;
  n.loop = true;
  const hp = audioCtx.createBiquadFilter();
  hp.type = "highpass";
  hp.frequency.value = 700;
  const g = audioCtx.createGain();
  g.gain.setValueAtTime(0.5, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
  n.connect(hp).connect(g).connect(audioCtx.destination);
  n.start(t);
  n.stop(t + 0.25);
  const o = audioCtx.createOscillator();
  const og = audioCtx.createGain();
  o.frequency.setValueAtTime(140, t);
  o.frequency.exponentialRampToValueAtTime(45, t + 0.18);
  og.gain.setValueAtTime(0.45, t);
  og.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
  o.connect(og).connect(audioCtx.destination);
  o.start(t);
  o.stop(t + 0.22);
}
// Someone rattling a locked door handle: a latch clunk, then a few tinny jingles, then nothing.
function playJingle() {
  if (!audioReady()) return;
  const t0 = audioCtx.currentTime;
  if (lockedDoorBuffer) {
    const src = audioCtx.createBufferSource();
    const gn = audioCtx.createGain();
    gn.gain.value = 0.9;
    src.buffer = lockedDoorBuffer;
    src.playbackRate.value = 0.96 + Math.random() * 0.08;
    src.connect(gn).connect(audioCtx.destination);
    src.start(t0);
    return;
  }
  const clink = (at, f, v) => {
    [1, 1.51, 2.3].forEach((m, i) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = i ? "sine" : "triangle";
      o.frequency.value = f * m;
      g.gain.setValueAtTime(v / (i + 1), at);
      g.gain.exponentialRampToValueAtTime(0.0001, at + 0.07 + i * 0.02);
      o.connect(g).connect(audioCtx.destination);
      o.start(at);
      o.stop(at + 0.14);
    });
  };
  const clunk = (at) => {
    const n = audioCtx.createBufferSource();
    n.buffer = noiseBuf;
    const lp = audioCtx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 400;
    const g = audioCtx.createGain();
    g.gain.value = 0.25;
    n.connect(lp).connect(g).connect(audioCtx.destination);
    n.start(at);
  };
  clunk(t0);
  [0.02, 0.1, 0.17, 0.3, 0.37, 0.52].forEach((dt, i) => clink(t0 + dt, 1900 + Math.random() * 1300, 0.05));
  clunk(t0 + 0.3);
  doorShake = 0.4;
}
function playKnock() {
  playFootstep(false);
  afterGameplay(() => playFootstep(false), 140);
}

function toggleFlashlight() {
  if (state.hiding || state.flags.capturePhase === "bound") return;
  if (state.flags.hints && state.flags.hints.f) hideHint();
  if (!state.inventory.flashlight) {
    return;
  }
  if (state.batteryLevel <= 0) {
    return;
  }
  if (state.held !== "flashlight") {
    state.held = "flashlight";
    state.flashlightOn = true;
    playClick();
    return;
  }
  state.flashlightOn = !state.flashlightOn;
  playClick();
}

// ---- captions: short lines at the bottom middle that fade away ----------------

let captionQueue = [];
let captionBusy = false;
let captionTimer = null;

function queueCaption(text) {
  return; // no on-screen log text any more; only the item popup and action prompts remain
  captionQueue.push(text);
  if (captionQueue.length > 3) captionQueue.shift();
  if (!captionBusy) showNextCaption();
}

function showNextCaption() {
  const el = document.getElementById("caption");
  const text = captionQueue.shift();
  if (!text) {
    captionBusy = false;
    el.style.opacity = "0";
    return;
  }
  captionBusy = true;
  el.textContent = text;
  el.style.opacity = "1";
  const hold = 2600 + text.length * 45;
  captionTimer = setTimeout(() => {
    el.style.opacity = "0";
    captionTimer = setTimeout(showNextCaption, 700); // let it fade before the next line
  }, hold);
}

function clearCaptions() {
  captionQueue = [];
  captionBusy = false;
  clearTimeout(captionTimer);
  document.getElementById("caption").style.opacity = "0";
}

function addLog(entry) {
  state.log.unshift(entry);
  state.log = state.log.slice(0, 6);
  queueCaption(entry);
}

// ---- screen switching -----------------------------------------------------

function showScreen(id) {
  const pausedSettings = id === "screen-settings" && state.settingsReturnTo === "paused";
  ["screen-title", "screen-settings", "Story-screen", "screen-explore"].forEach((s) => {
    document.getElementById(s).classList.toggle("hidden", s !== id && !(pausedSettings && s === "screen-explore"));
  });
  document.getElementById("screen-explore").inert = pausedSettings;
  if (id === "screen-title") renderTitleMenu();
  syncMenuState();
}
function syncMenuState() {
  document.body.classList.toggle("game-menu-open", !canAdvanceWorld());
  syncGameAudio();
}
let doorPress = null;
function clearMenuMovement() {
  doorPress = null;
  keys.clear();
  moveVX = moveVZ = padMoveX = padMoveY = 0;
  padSprint = padCrouch = false;
}

// ---- title screen and saved runs ---------------------------------------------

const RUN_SAVE_KEY = "hollowhouse.run.v1:" + new URL(".", location.href).pathname;
const RUN_SAVE_INTERVAL = 5000;
const RUN_SAVE_FIELDS = ["flags", "inventory", "doorsOpen", "frontDoorOpen", "held",
  "flashlightOn", "batteryLevel", "batteries", "cans", "log", "entity", "serviceBell", "upstairsTv",
  "hunterNoise", "distract", "hideExitGrace"];
let savedRun = null;
let saveOnDevice = false;
let runInProgress = false;
let runAtTitle = false;
let nextAutosave = 0;

function runLocation(x, z) {
  if (inStorageRoom(x, z)) return "Storage room";
  if (x < 21 && z >= DOOR_ROW) return "Outside";
  if (levelOf(x) === 2) return z >= 13 ? "Lower level" : "Basement";
  return levelOf(x) === 1 ? "Second floor" : "Ground floor";
}

function loadRunSave() {
  try {
    const save = JSON.parse(localStorage.getItem(RUN_SAVE_KEY) || "null");
    const at = save?.position;
    const data = save?.run;
    if (!at || ![at.x, at.z, at.yaw, at.pitch].every(Number.isFinite) ||
        at.x < 0 || at.x >= MAP[0].length || at.z < 0 || at.z >= MAP.length ||
        !data?.flags || !data.inventory || !data.doorsOpen || !data.entity ||
        ![data.batteryLevel, save.gameplayMs, save.stamina, save.lastScareT].every(Number.isFinite) ||
        !Array.isArray(save.husks)) return;
    savedRun = save;
    saveOnDevice = true;
  } catch (e) {} // storage may be blocked or contain an incomplete save
}

function runCanBeSaved() {
  return runInProgress && !runAtTitle && !state.transition &&
    (["explore", "paused", "inventory", "reading"].includes(state.phase) ||
      (state.phase === "settings" && state.settingsReturnTo === "paused"));
}

function saveCreature(creature) {
  const { mesh, puddle, stain, ...data } = creature;
  const model = mesh && { position: mesh.position.toArray(), rotation: mesh.rotation.toArray(),
    scale: mesh.scale.toArray(), visible: mesh.visible };
  return { data, model, puddle: puddle ? puddle.visible : null };
}

function saveRun() {
  if (!runCanBeSaved()) return;
  nextAutosave = gameplayMs + RUN_SAVE_INTERVAL;
  const p = yawObject.position, hide = state.hiding;
  const run = Object.fromEntries(RUN_SAVE_FIELDS.map((name) => [name, state[name]]));
  const position = { x: hide ? hide.fx : p.x, z: hide ? hide.fz : p.z,
    yaw: yawObject.rotation.y, pitch: camera.rotation.x - reachPitchApplied };
  try {
    const hiding = hide && { id: hide.id, heldItem: hide.heldItem, light: hide.light,
      time: hide.time, quiet: hide.quiet, ready: hide.ready };
    const snapshot = JSON.stringify({
      position, run, hiding, husks: husks.map(saveCreature), finale: finale && saveCreature(finale),
      gameplayMs, lastScareT, propFired, elevAnim, stamina, exhausted, staminaDelay,
    });
    savedRun = JSON.parse(snapshot);
    localStorage.setItem(RUN_SAVE_KEY, snapshot);
    saveOnDevice = true;
  } catch (e) {
    saveOnDevice = false;
  }
}

function clearRunSave() {
  savedRun = null;
  saveOnDevice = runInProgress = runAtTitle = false;
  try { localStorage.removeItem(RUN_SAVE_KEY); } catch (e) {}
}

function renderTitleMenu() {
  const canContinue = runAtTitle || Boolean(savedRun);
  const details = document.getElementById("title-save-info");
  if (!titleContinueButton) {
    titleStartButton.textContent = canContinue ? "Continue" : "Start";
    return;
  }
  titleContinueButton.classList.toggle("hidden", !canContinue);
  titleStartButton.classList.toggle("primary-button", !canContinue);
  titleStartButton.classList.toggle("secondary-button", canContinue);
  details?.classList.toggle("hidden", !canContinue);
  const at = runAtTitle ? yawObject.position : savedRun?.position;
  if (at && details) details.textContent = runLocation(at.x, at.z) + (saveOnDevice ? " \u00B7 Saved on this device" : " \u00B7 This tab");
}

function restoreCreature(record, mesh) {
  if (record.model) {
    mesh.position.fromArray(record.model.position);
    mesh.rotation.fromArray(record.model.rotation);
    mesh.scale.fromArray(record.model.scale);
    mesh.visible = record.model.visible;
    scene.add(mesh);
  }
  return { ...record.data, mesh };
}

function restoreRun(save) {
  const { position, run } = save;
  resetRun();
  RUN_SAVE_FIELDS.forEach((name) => { if (Object.hasOwn(run, name)) state[name] = run[name]; });
  gameplayMs = save.gameplayMs;
  nextAutosave = gameplayMs + RUN_SAVE_INTERVAL;
  lastScareT = save.lastScareT;
  Object.assign(propFired, save.propFired);
  elevAnim = save.elevAnim;
  stamina = save.stamina;
  exhausted = save.exhausted;
  staminaDelay = save.staminaDelay;
  if (state.flags.props?.lobbyDies) state.flags.lobbyDead = true; // finish a light failure that was already triggered
  enterExplore({ x: position.x, z: position.z, yaw: position.yaw });
  camera.rotation.x = position.pitch;
  if (save.finale) restoreFinalEncounter(save.finale);
  husks = save.husks.map((record) => {
    const h = restoreCreature(record, record.data.boss ? makeGrinner() : makeHuskMesh(record.data.v));
    if (typeof record.puddle === "boolean") {
      h.puddle = inkPuddle(h.hx, h.hz, 0.75);
      h.puddle.visible = record.puddle;
      scene.add(h.puddle);
    }
    return h;
  });
  if (state.inventory.elevKey && !state.flags.grinner && !state.flags.finale) afterGameplay(spawnGrinner, 1200);
  const h = save.hiding && HOTSPOTS.find((spot) => spot.id === save.hiding.id && (spot.hide || spot.storageCover) && !spot.disabled);
  if (save.hiding) {
    state.held = save.hiding.heldItem;
    state.flashlightOn = save.hiding.light;
    if (h) {
      enterHide(h, true);
      if (state.hiding) {
        Object.assign(state.hiding, { time: save.hiding.time, quiet: save.hiding.quiet, ready: save.hiding.ready });
        updateHiding(0);
      }
    }
  }
}

function continueRun() {
  if (state.phase !== "title" || (!runAtTitle && !savedRun)) return;
  initAudio();
  if (runAtTitle) {
    runAtTitle = false;
    state.phase = "explore";
    showScreen("screen-explore");
    clock.start();
    frameNeedsRender = true;
    renderer.domElement.requestPointerLock();
  } else {
    // Restore from a copy so gameplay can never mutate the last successful snapshot.
    restoreRun(structuredClone(savedRun));
  }
}

function saveOnPageHide() {
  if (document.visibilityState === "hidden") saveRun();
}
window.addEventListener("pagehide", saveRun);
document.addEventListener("visibilitychange", saveOnPageHide);

function resetRun() {
  doorPress = null;
  gameplayMs = 0;
  gameplayTimers.length = 0;
  state.hideExitGrace = 0;
  clearFurnitureViews();
  if (caughtAnim) { camera.rotation.x = 0; camera.rotation.z = 0; }
  caughtAnim = null; stepZ = 0;
  state.transition = null;
  document.getElementById("transition-fade").classList.remove("active");
  state.reach = null;
  reachDrop = reachPitchApplied = 0;
  camera.position.set(0, 0, 0);
  camera.rotation.set(0, 0, 0);
  elevAnim = null;
  state.flags = {};
  state.log = [];
  state.inventory = {};
  state.cans = 0; thrown.forEach((t) => scene.remove(t.m)); thrown = [];
  state.held = null;
  posedItem = null;
  heldStride = heldBobTime = 0;
  state.batteries = 0;
  state.flashlightOn = false;
  state.batteryLevel = 100;
  state.frontDoorOpen = false;
  state.doorsOpen = {};
  flashlightCurrentIntensity = 0;
  flashlightFlickerTimer = 0;
  state.activeNpc = null;
  state.dialogueNode = "start";
  state.entity = { mode: "idle", timer: 0, x: 0, z: 0, beat: 0, dark: 0, path: null, repath: 0 };
  state.hunterNoise = null;
  state.distract = null;
  state.serviceBell = null;
  state.upstairsTv = null;
  entityGroup.scale.set(1, 1, 1);
  entityGroup.visible = false;
  clearScares();
  clearHusks();
  state.hiding = null; stamina = 1; exhausted = false; loudT = 0;
  state.crouch = false; crouchK = 0;
  if (typeof resetDirector === "function") resetDirector();
  if (typeof hideEl !== "undefined" && hideEl) hideEl.style.display = "none";
  if (typeof vanishWatcher === "function") { vanishWatcher(true); watchers.cd = 14; }
  closeBreaker();
  state.swing = null;
  walkedDist = 0;
  clearFinale();
  scareBlackout = 0;
  eventTimer = 25;
  lastScareT = -999;
  fakeoutAt = 0;
  lastEventKind = "";
  Object.keys(propFired).forEach((id) => delete propFired[id]);
  stingIdx = 0;
  voiceCool = 0;
  moveVX = moveVZ = 0;
  setFear(0);
  keys.clear();
  clearCaptions();
}

function startNewRun() {
  initAudio();
  resetRun();
  clearRunSave();
  openingSeen = false;
  state.phase = "story";
  showScreen("Story-screen");
  document.getElementById("Story-screen").classList.add("fade-in");
  typeStory();
}

const newGameDialog = document.getElementById("new-game-dialog");
const titleContinueButton = document.getElementById("title-continue-button");
const titleStartButton = document.getElementById("title-start-button");
titleContinueButton?.addEventListener("click", continueRun);
titleStartButton.addEventListener("click", () => {
  if (state.phase !== "title") return;
  if (!runAtTitle && !savedRun) {
    startNewRun();
  } else if (!titleContinueButton) {
    continueRun();
  } else if (typeof newGameDialog?.showModal === "function") {
    newGameDialog.returnValue = "";
    newGameDialog.showModal();
  } else if (window.confirm("Start over and replace your saved run?")) {
    startNewRun();
  }
});
newGameDialog?.addEventListener("close", () => {
  if (state.phase === "title" && newGameDialog.returnValue === "start") startNewRun();
});

document.getElementById("title-settings-button").addEventListener("click", () => {
  state.settingsReturnTo = "title";
  state.phase = "settings";
  showScreen("screen-settings");
  renderSettings();
  document.querySelector("[data-settings-tab][aria-pressed='true']").focus();
});

document.getElementById("settings-back-button").addEventListener("click", () => {
  rebindAction = null;
  if (state.settingsReturnTo === "paused") {
    state.phase = "paused";
    showScreen("screen-explore");
    document.getElementById("pause-resume-button").focus();
  } else {
    state.phase = "title";
    showScreen("screen-title");
    document.getElementById("title-settings-button").focus();
  }
});

// ---- pause menu ---------------------------------------------------------------

function openPauseMenu() {
  if (state.phase !== "explore") return;
  state.phase = "paused";
  clearMenuMovement();
  saveRun();
  const p = yawObject.position;
  const locationLabel = document.getElementById("pause-location");
  const goal = document.getElementById("pause-goal");
  const saveStatus = document.getElementById("pause-save-status");
  if (locationLabel) locationLabel.textContent = runLocation(p.x, p.z);
  if (goal) goal.textContent = currentGoal();
  if (saveStatus) saveStatus.textContent = saveOnDevice
    ? (state.transition ? "Last autosave kept during travel" : "Progress saved on this device")
    : "Progress available in this tab";
  syncMenuState();
  document.getElementById("pause-overlay").classList.remove("hidden");
  document.getElementById("pause-resume-button").focus();
  if (document.pointerLockElement === renderer.domElement) {
    document.exitPointerLock();
  }
}

function closePauseMenu() {
  if (state.phase !== "paused") return;
  document.getElementById("pause-overlay").classList.add("hidden");
  state.phase = "explore";
  clearMenuMovement();
  syncMenuState();
  renderer.domElement.requestPointerLock();
}

document.getElementById("pause-resume-button").addEventListener("click", closePauseMenu);

document.getElementById("pause-settings-button").addEventListener("click", () => {
  state.settingsReturnTo = "paused";
  state.phase = "settings";
  showScreen("screen-settings");
  renderSettings();
  document.querySelector("[data-settings-tab][aria-pressed='true']").focus();
});

document.getElementById("pause-leave-button").addEventListener("click", () => {
  if (state.phase !== "paused") return;
  saveRun();
  runAtTitle = runInProgress;
  if (document.pointerLockElement === renderer.domElement) {
    document.exitPointerLock();
  }
  document.getElementById("pause-overlay").classList.add("hidden");
  state.phase = "title";
  showScreen("screen-title");
});

// ---- settings that stick, key rebinding and gamepad ----------------------------

const ACTIONS = [
  ["forward", "Move forward", "w"],
  ["back", "Move back", "s"],
  ["left", "Move left", "a"],
  ["right", "Move right", "d"],
  ["interact", "Interact", "e"],
  ["flash", "Flashlight", "f"],
  ["sprint", "Run", "shift"],
  ["crouch", "Hold to crouch", "c"],
  ["inv", "Inventory", "tab"],
  ["switch", "Switch item", "capslock"],
  ["battery", "Change batteries", "r"],
  ["throw", "Throw a can", "g"],
];
let rebindAction = null;
let keyMap = {};
let defaultKeys = new Set(ACTIONS.map((a) => a[2]));

function boundKey(action) {
  const a = ACTIONS.find((x) => x[0] === action);
  return (state.settings.binds && state.settings.binds[action]) || a[2];
}
function rebuildKeyMap() {
  keyMap = {};
  ACTIONS.forEach(([id, , def]) => { keyMap[boundKey(id)] = def; });
}
// what the player pressed -> the key the game logic expects. Keys that were moved away from an action do nothing.
function canonKey(k) {
  if (k === " ") k = "space";
  if (keyMap[k] !== undefined) return keyMap[k];
  if (defaultKeys.has(k)) return "__unbound";
  return k;
}
function kn(action) {
  const k = boundKey(action);
  return k === "capslock" ? "Caps Lock" : k.length === 1 ? k.toUpperCase() : k.charAt(0).toUpperCase() + k.slice(1);
}
function captureRebind(e) {
  e.preventDefault();
  const k = e.key === " " ? "space" : e.key.toLowerCase();
  const act = rebindAction;
  rebindAction = null;
  if (k !== "escape" && !["escape", "enter"].includes(k)) {
    // swap with whichever action already uses this key
    const other = ACTIONS.find(([id]) => id !== act && boundKey(id) === k);
    if (other) state.settings.binds[other[0]] = boundKey(act);
    state.settings.binds[act] = k;
    rebuildKeyMap();
    saveSettings();
  }
  renderSettings();
}

function saveSettings() {
  try { localStorage.setItem("hollowhouse.settings", JSON.stringify(state.settings)); } catch (e) {}
}
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem("hollowhouse.settings") || "null");
    if (s && typeof s === "object") {
      ["showPrompts", "soundOn", "shake"].forEach((k) => { if (typeof s[k] === "boolean") state.settings[k] = s[k]; });
      ["brightness", "sens", "volume", "res"].forEach((k) => { if (typeof s[k] === "number" && isFinite(s[k])) state.settings[k] = s[k]; });
      if (s.binds && typeof s.binds === "object") state.settings.binds = s.binds;
    }
  } catch (e) {}
  rebuildKeyMap();
}
function applySettings() {
  const b = state.settings.brightness;
  renderer.toneMappingExposure = 1.25 * b;
  ambientLight.intensity = 0.14 * b;
  if (masterGain) masterGain.gain.value = state.settings.volume;
  if (dryBus) dryBus.gain.value = state.settings.volume;
  if (readerAudioBus) readerAudioBus.gain.value = state.settings.volume;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2) * [1, 0.75, 0.5][state.settings.res || 0]); // sharpness
  try { resizeRenderer(); } catch (e) {} // (not ready yet while the page is still loading)
}
loadSettings();

// ---- gamepad: left stick moves, right stick looks, A interact, X flashlight, Y switch item,
// triggers / L3 run, Select inventory, Start pause. A also presses the main button on menu screens.
let padMoveX = 0, padMoveY = 0, padSprint = false, padCrouch = false;
let padPrev = [];
function padButtonEdge(i) {
  const gp = navigator.getGamepads && navigator.getGamepads()[0];
  const now = !!(gp && gp.buttons[i] && gp.buttons[i].pressed);
  const was = !!padPrev[i];
  padPrev[i] = now;
  return now && !was;
}
function pollGamepad(dt) {
  let gp = null;
  try { gp = (navigator.getGamepads && navigator.getGamepads()[0]) || null; } catch (e) {}
  if (!gp) { if (doorPress?.input === "pad") doorPress = null; padMoveX = padMoveY = 0; padSprint = padCrouch = false; return; }
  const dz = (v) => (Math.abs(v) < 0.18 ? 0 : (v - Math.sign(v) * 0.18) / 0.82);
  const b = (i) => !!(gp.buttons[i] && gp.buttons[i].pressed);
  const edge = (i) => { const now = b(i); const was = !!padPrev[i]; padPrev[i] = now; return now && !was; };
  const press = [0, 1, 2, 3, 8, 9].map((i) => [i, edge(i)]).reduce((o, [i, v]) => { o[i] = v; return o; }, {});
  const ph = state.phase;
  const click = (id) => { const el = document.getElementById(id); if (el && !el.classList.contains("hidden")) el.click(); };
  if (ph === "explore" && !state.activeNpc && !state.transition) {
    padMoveX = dz(gp.axes[0] || 0);
    padMoveY = -dz(gp.axes[1] || 0);
    padSprint = b(6) || b(7) || b(10);
    padCrouch = b(11);
    const lx = dz(gp.axes[2] || 0), ly = dz(gp.axes[3] || 0);
    if (!state.hiding) {
      yawObject.rotation.y -= lx * 2.6 * state.settings.sens * dt;
      camera.rotation.x = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, camera.rotation.x - ly * 2.0 * state.settings.sens * dt));
    } else padMoveX = padMoveY = 0;
    if (press[0]) {
      if (johnFightActive() && state.held === "axe" && (facesJohn(2.8) || !nearestInteractable())) swingAxe();
      else beginDoorPress("pad");
    }
    if (!b(0)) endDoorPress("pad");
    if (state.phase !== "explore") return;
    if (press[2]) toggleFlashlight();
    if (press[3]) cycleHeld();
    if (padButtonEdge(5)) useBatteries();
    if (press[8]) openInventory();
    if (press[9]) openPauseMenu();
  } else {
    padMoveX = padMoveY = 0;
    padSprint = padCrouch = false;
    if (ph === "explore" && state.activeNpc) {
      const choices = [...document.querySelectorAll("#dialogue-choices button:not(:disabled)")];
      const selected = choices.indexOf(document.activeElement);
      const up = edge(12), down = edge(13);
      if (press[1]) closeDialogue();
      else if (press[0]) choices[Math.max(0, selected)]?.click();
      else if ((up || down) && choices.length) {
        const next = selected < 0 ? 0 : (selected + (up ? -1 : 1) + choices.length) % choices.length;
        choices[next].focus({ focusVisible: true });
      }
    } else if (ph === "title" && press[0] && !newGameDialog?.open) {
      (titleContinueButton && (savedRun || runAtTitle) ? titleContinueButton : titleStartButton).click();
    }
    else if (ph === "story" && press[0]) document.getElementById("Story-screen").click();
    else if (ph === "paused" && (press[0] || press[9])) closePauseMenu();
    else if (ph === "settings" && press[1]) click("settings-back-button");
    else if (ph === "inventory" && (press[1] || press[8] || press[9])) closeInventory();
    else if (ph === "reading" && (press[0] || press[1])) closeReader();
    else if (ph === "caught" && press[0]) click("caught-retry-button");
    else if (ph === "ending" && press[0]) click("ending-return");
    else if (ph === "inventory" && press[3]) cycleHeld();
  }
}

// ---- settings screen ---------------------------------------------------------

const SHARP_NAMES = ["Sharp", "Balanced", "Soft (faster)"];
const SETTINGS_RANGES = [["set-brightness", "brightness"], ["set-sens", "sens"], ["set-volume", "volume"]];
const settingsTabs = [...document.querySelectorAll("[data-settings-tab]")];
function selectSettingsTab(tab) {
  rebindAction = null;
  settingsTabs.forEach((button) => {
    const selected = button === tab;
    button.setAttribute("aria-pressed", selected);
    document.getElementById(button.getAttribute("aria-controls")).hidden = !selected;
  });
  renderSettings();
}
function renderSettingValue(id, value) {
  document.getElementById(id + "-value").textContent = Math.round(value * 100) + "%";
}
function renderSettings() {
  const paused = state.settingsReturnTo === "paused";
  document.getElementById("settings-pause-status").classList.toggle("hidden", !paused);
  document.getElementById("settings-back-button").textContent = paused ? "Back to Pause" : "Back to Title";
  document.getElementById("toggle-res").textContent = SHARP_NAMES[state.settings.res || 0];
  [["toggle-shake", "shake"], ["toggle-prompts", "showPrompts"], ["toggle-sound", "soundOn"]].forEach(([id, key]) => {
    const button = document.getElementById(id);
    const enabled = state.settings[key];
    button.textContent = enabled ? "On" : "Off";
    button.setAttribute("aria-pressed", enabled);
  });
  SETTINGS_RANGES.forEach(([id, key]) => {
    document.getElementById(id).value = state.settings[key];
    renderSettingValue(id, state.settings[key]);
  });
  const list = document.getElementById("bind-list");
  const focusedAction = document.activeElement?.dataset.bindAction;
  list.replaceChildren();
  ACTIONS.forEach(([id, label]) => {
    const row = document.createElement("div");
    row.className = "bind-row";
    const span = document.createElement("span");
    span.textContent = label;
    const button = document.createElement("button");
    button.dataset.bindAction = id;
    button.textContent = rebindAction === id ? "Press a key\u2026" : kn(id);
    button.setAttribute("aria-label", label + ", " + button.textContent);
    button.addEventListener("click", () => { rebindAction = id; renderSettings(); });
    row.append(span, button);
    list.appendChild(row);
    if (id === focusedAction) button.focus({ preventScroll: true });
  });
}
settingsTabs.forEach((tab) => tab.addEventListener("click", () => selectSettingsTab(tab)));
SETTINGS_RANGES.forEach(([id, k]) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener("input", () => {
    state.settings[k] = parseFloat(el.value);
    applySettings();
    renderSettingValue(id, state.settings[k]);
    saveSettings();
  });
});
const resetBindsBtn = document.getElementById("reset-binds");
resetBindsBtn.addEventListener("click", () => { rebindAction = null; state.settings.binds = {}; rebuildKeyMap(); saveSettings(); renderSettings(); });


document.getElementById("toggle-sound").addEventListener("click", () => {
  setSoundEnabled(!state.settings.soundOn);
  saveSettings();
  renderSettings();
});

document.getElementById("toggle-prompts").addEventListener("click", () => {
  state.settings.showPrompts = !state.settings.showPrompts;
  saveSettings();
  renderSettings();
});
document.getElementById("toggle-res").addEventListener("click", () => {
  state.settings.res = ((state.settings.res || 0) + 1) % SHARP_NAMES.length;
  applySettings();
  saveSettings();
  renderSettings();
});
document.getElementById("toggle-shake").addEventListener("click", () => {
  state.settings.shake = !state.settings.shake;
  saveSettings();
  renderSettings();
});

// ---- HUD / log --------------------------------------------------------------

// ---- story screen -------------------------------------------------

const storyPrompt = document.getElementById("story-prompt");
document.getElementById("Story-screen").addEventListener("click", (event) => {
  if (state.phase !== "story") return;

  const textEl = document.getElementById("story-text");
  if (!(storyPrompt.tagName === "BUTTON" && event.target === storyPrompt) && textEl.textContent.length < storyString.length) {
    clearInterval(typeInterval);
    textEl.textContent = storyString;
    storyPrompt.classList.remove("hidden");
    return;
  }
  clearInterval(typeInterval);
  enterExplore();
});

function enterExplore(at) {
  runInProgress = true;
  state.phase = "explore";
  showScreen("screen-explore");
  yawObject.position.set(at ? at.x : PLAYER_START.x, EYE_HEIGHT, at ? at.z : PLAYER_START.y);
  yawObject.rotation.y = at ? at.yaw : 0;
  camera.rotation.x = 0;
  buildWorld();
  yawObject.position.y = state.flags.capturePhase === "bound" ? 1.06 : EYE_HEIGHT + floorHeight(yawObject.position.x, yawObject.position.z);
  clock.start();
  renderer.setAnimationLoop(gameLoop);
  if (!at) {
    runOpening();
    saveRun();
  }
  if (typeof renderer.domElement.requestPointerLock === "function") {
    renderer.domElement.requestPointerLock()?.catch(() => onPointerLockChange());
  }
}

// ---- typewriter effect ------------------------------------------------------

const storyString = PROTAGONIST.storyIntro;
let typeInterval;

function typeStory() {
  const textEl = document.getElementById("story-text");
  textEl.textContent = "";
  const explicitButton = storyPrompt.tagName === "BUTTON";
  storyPrompt.classList.toggle("hidden", !explicitButton);
  if (explicitButton) storyPrompt.focus();
  let i = 0;
  clearInterval(typeInterval);
  typeInterval = setInterval(() => {
    textEl.textContent += storyString.charAt(i);
    i++;
    if (i >= storyString.length) {
      clearInterval(typeInterval);
      if (!explicitButton) setTimeout(() => storyPrompt.classList.remove("hidden"), 1000);
    }
  }, 45);
}

// ---- Three.js scene setup -----------------------------------------------------

const canvas = document.getElementById("viewport");
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
} catch (error) {
  const status = document.getElementById("title-load-status");
  if (status && typeof THREE !== "undefined") {
    status.textContent = "3D graphics could not start. Check that WebGL is available in this browser.";
    status.classList.remove("hidden");
  }
  throw error;
}
renderer.localClippingEnabled = true;
// filmic look: gentle tone curve, soft shadows from the flashlight
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.25;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

const scene = new THREE.Scene();
scene.fog = new THREE.Fog(0x000000, 0.1, DARK_RANGE);
scene.background = new THREE.Color(0x0b0a0d);

const camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.05, 100);
const yawObject = new THREE.Object3D();
yawObject.add(camera);
scene.add(yawObject);

const ambientLight = new THREE.AmbientLight(0xffffff, 0.14);
scene.add(ambientLight);
applySettings(); // saved brightness / volume


// A restrained reflector profile for the existing spotlight. This modulates
// only rendered light; range, cone, intensity, battery and beam tests stay put.
function createFlashlightProfile() {
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const ctx = c.getContext("2d");
  if (!ctx) return null; // the original plain cone is still a valid fallback
  const profile = ctx.createRadialGradient(128, 128, 0, 128, 128, 128);
  profile.addColorStop(0, "#ffffff");
  profile.addColorStop(0.16, "#ffffff");
  profile.addColorStop(0.48, "#f5f5f5");
  profile.addColorStop(0.78, "#e0e0e0");
  profile.addColorStop(1, "#d6d6d6");
  ctx.fillStyle = profile;
  ctx.fillRect(0, 0, 256, 256);
  const texture = new THREE.CanvasTexture(c);
  texture.name = "flashlight-reflector-profile";
  texture.colorSpace = THREE.NoColorSpace; // numeric light transmission
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  return texture;
}
const flashlightLight = new THREE.SpotLight(0xfff0d0, 0, 18, 0.42, 0.55, 1.5); // warm, soft-edged cone that falls off with distance
flashlightLight.map = createFlashlightProfile();
flashlightLight.castShadow = true;
flashlightLight.shadow.mapSize.set(1024, 1024);
flashlightLight.shadow.camera.near = 0.1;
flashlightLight.shadow.camera.far = 15;
flashlightLight.shadow.bias = -0.0004;
flashlightLight.shadow.normalBias = 0.03;
flashlightLight.shadow.radius = 4;
flashlightLight.position.set(0, 0, 0);
camera.add(flashlightLight);
camera.add(flashlightLight.target);
flashlightLight.target.position.set(0, 0, -1);

// soft spill: a wide, dim cone around the beam so walls beside it are faintly readable, not a black void
const flashSpill = new THREE.SpotLight(0xffe6c0, 0, 12, 1.0, 1.0, 2);
flashSpill.position.set(0, 0, 0);
camera.add(flashSpill);
camera.add(flashSpill.target);
flashSpill.target.position.set(0, 0, -1);
// bounce: light that comes back off whatever the beam hits (far hall wall, floor, a door), so rooms and corridors fill in
const flashBounce = new THREE.PointLight(0xffdcae, 0, 9, 2);
scene.add(flashBounce);
const FLASHLIGHT_MAX_INTENSITY = 30; // tight beam with real falloff, so it needs more punch
const FLASHLIGHT_RAMP_SPEED = 160; // intensity/second — about a tenth of a second, so on/off feels instant
let flashlightCurrentIntensity = 0;
let flashlightFlickerTimer = 0;

const worldGroup = new THREE.Group();
scene.add(worldGroup);

// A real flashlight: barrel, grip rings, flared head, glass lens, switch.
// Built pointing down -Z. unlit=true gives the always-visible first-person copy.
// first-person parts are drawn on top of everything, shaded with a soft fake-light matcap so they read as round objects
const VM_MATCAP = (() => {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const x = c.getContext("2d");
  const g = x.createRadialGradient(44, 38, 4, 64, 64, 72);
  g.addColorStop(0, "#ffffff"); g.addColorStop(0.3, "#c4c4c4"); g.addColorStop(0.75, "#5a5a5a"); g.addColorStop(1, "#1c1c1c");
  x.fillStyle = g; x.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
})();
const vmMat = (color) => new THREE.MeshMatcapMaterial({ color, matcap: VM_MATCAP, depthTest: false });
// a bare hand, wrist and jacket sleeve; `grip` positions it for a flashlight barrel or an axe handle
function addViewHand(group, kind, order) {
  const skin = 0xcaa38a, sleeve = 0x3b4148;
  const part = (geo, color, x, y, z, sx, sy, sz, rx, ry, rz) => {
    const m = new THREE.Mesh(geo, vmMat(color));
    m.position.set(x, y, z);
    m.scale.set(sx || 1, sy || 1, sz || 1);
    m.rotation.set(rx || 0, ry || 0, rz || 0);
    m.renderOrder = order++;
    group.add(m);
    return m;
  };
  const ball = new THREE.SphereGeometry(1, 14, 10);
  const cap = new THREE.CapsuleGeometry(0.0105, 0.032, 4, 8);
  if (kind === "light") {
    part(ball, skin, 0.004, -0.014, 0.045, 0.048, 0.04, 0.066); // palm
    for (let i = 0; i < 4; i++) { // fingers curled round the barrel: across the underside, then up the near side
      part(cap, skin, 0.0, -0.03, 0.012 + i * 0.02, 1, 1.35 - i * 0.1, 1, 0, 0, Math.PI / 2);
      part(cap, skin, -0.034, -0.012, 0.012 + i * 0.02, 0.9, 0.6, 0.9);
    }
    part(cap, skin, 0.03, 0.026, -0.012, 1, 1, 1, Math.PI / 2 - 0.2, 0, 0.3); // thumb along the top
    part(new THREE.CylinderGeometry(0.026, 0.03, 0.08, 10), skin, 0.02, -0.04, 0.12, 1, 1, 1, Math.PI / 2 - 0.3, 0, -0.15); // wrist
    part(new THREE.CylinderGeometry(0.04, 0.05, 0.5, 12), sleeve, 0.05, -0.095, 0.38, 1, 1, 1, Math.PI / 2 - 0.36, 0, -0.17); // jacket sleeve
    part(new THREE.TorusGeometry(0.042, 0.007, 6, 14), 0x23272c, 0.034, -0.062, 0.18, 1, 1, 1, Math.PI / 2 - 0.36, 0, -0.17); // cuff
  } else { // axe grip: handle runs along x
    part(ball, skin, -0.2, 0, 0, 0.07, 0.046, 0.05);
    for (let i = 0; i < 4; i++) part(cap, skin, -0.27 + i * 0.045, -0.036, 0, 1, 1, 1, 0, 0, 0).rotation.x = Math.PI / 2 * 0; // fingers under the handle
    part(cap, skin, -0.16, 0.034, 0.002, 1, 1, 1, 0, 0, Math.PI / 2); // thumb over the top
    part(new THREE.CylinderGeometry(0.026, 0.03, 0.08, 10), skin, -0.33, -0.004, 0, 1, 1, 1, 0, 0, Math.PI / 2); // wrist
    part(new THREE.CylinderGeometry(0.04, 0.05, 0.5, 12), sleeve, -0.62, -0.01, 0, 1, 1, 1, 0, 0, Math.PI / 2); // sleeve
  }
}
function buildFlashlightModel(unlit) {
  const mat = (color) =>
    unlit
      ? vmMat(color)
      : new THREE.MeshStandardMaterial({ color, roughness: 0.45, metalness: 0.5 });
  const group = new THREE.Group();
  let order = 999;
  const add = (mesh) => {
    if (unlit) mesh.renderOrder = order++;
    group.add(mesh);
    return mesh;
  };
  const barrel = add(new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.028, 0.2, 14), mat(0x34373a)));
  barrel.rotation.x = Math.PI / 2;
  [0.05, 0.08].forEach((z) => {
    const ring = add(new THREE.Mesh(new THREE.CylinderGeometry(0.0295, 0.0295, 0.014, 14), mat(0x15161a)));
    ring.rotation.x = Math.PI / 2;
    ring.position.z = z;
  });
  const tail = add(new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.02, 14), mat(0x4a4e52)));
  tail.rotation.x = Math.PI / 2;
  tail.position.z = 0.108;
  const head = add(new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.05, 0.07, 14), mat(0x4a4e52)));
  head.rotation.x = Math.PI / 2;
  head.position.z = -0.135;
  const lensMat = unlit
    ? new THREE.MeshBasicMaterial({ color: 0x2a3236, depthTest: false })
    : new THREE.MeshStandardMaterial({ color: 0x9aa6aa, roughness: 0.2, metalness: 0.3 });
  const lens = add(new THREE.Mesh(new THREE.CircleGeometry(0.043, 14), lensMat));
  lens.rotation.y = Math.PI;
  lens.position.z = -0.1715;
  const sw = add(new THREE.Mesh(new THREE.BoxGeometry(0.014, 0.012, 0.03), mat(0xa03030)));
  sw.position.set(0, 0.031, 0.015);
  return { group, lensMat };
}

function addFlashlightModel(x, y, z) {
  const m = buildFlashlightModel(false).group;
  m.rotation.y = Math.PI / 2 + 0.3; // lying on its side, angled a little
  m.position.set(x, y, z);
  worldGroup.add(m);
}

// two cylindrical cells lying on their sides: black body, copper top, silver nub, with a faint warm glow so they catch the eye in the dark
let batteryGlowTex = null;
function addBatteryModel(x, baseY, z) {
  if (!batteryGlowTex) {
    const cv = document.createElement("canvas"); cv.width = cv.height = 64;
    const cx = cv.getContext("2d"), g = cx.createRadialGradient(32, 32, 0, 32, 32, 32);
    g.addColorStop(0, "rgba(255,205,120,0.9)"); g.addColorStop(0.35, "rgba(255,170,70,0.28)"); g.addColorStop(1, "rgba(255,150,50,0)");
    cx.fillStyle = g; cx.fillRect(0, 0, 64, 64);
    batteryGlowTex = new THREE.CanvasTexture(cv);
  }
  const body = new THREE.MeshStandardMaterial({ color: 0x17140f, roughness: 0.4, metalness: 0.5 });
  const copper = new THREE.MeshStandardMaterial({ color: 0xb8702a, roughness: 0.3, metalness: 0.85, emissive: 0x4a2a0a, emissiveIntensity: 0.3 });
  const silver = new THREE.MeshStandardMaterial({ color: 0xc8ccd0, roughness: 0.25, metalness: 0.9 });
  const grp = new THREE.Group();
  grp.position.set(x, baseY, z);
  grp.rotation.y = x * 2.7 + z * 1.3;
  const r = 0.018, L = 0.09;
  [-1, 1].forEach((sd, i) => {
    const cell = new THREE.Group();
    cell.position.set(0, r, sd * (r + 0.004));
    cell.rotation.z = Math.PI / 2; cell.rotation.y = i ? 0.04 : -0.03;
    const b = new THREE.Mesh(new THREE.CylinderGeometry(r, r, L * 0.62, 14), body); b.position.y = -L * 0.19; cell.add(b);
    const c = new THREE.Mesh(new THREE.CylinderGeometry(r, r, L * 0.38, 14), copper); c.position.y = L * 0.31; cell.add(c);
    const ring = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.02, r * 1.02, 0.006, 14), silver); ring.position.y = L * 0.115; cell.add(ring);
    const nub = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.38, r * 0.38, 0.008, 10), silver); nub.position.y = L * 0.5 + 0.004; cell.add(nub);
    const end = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.99, r * 0.99, 0.003, 14), silver); end.position.y = -L * 0.5; cell.add(end);
    grp.add(cell);
  });
  const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: batteryGlowTex, transparent: true, opacity: 0.18, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }));
  glow.scale.set(0.24, 0.24, 1); glow.position.set(0, 0.05, 0);
  grp.add(glow);
  worldGroup.add(grp);
  return grp;
}
function addKeyModel(x, y, z, scale = 1) {
  const brass = new THREE.MeshStandardMaterial({ color: 0xb8963a, emissive: 0x2a2008, roughness: 0.35, metalness: 0.7 });
  const g = new THREE.Group();
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.035, 0.009, 6, 14), brass);
  ring.rotation.x = Math.PI / 2;
  ring.position.x = -0.06;
  const stem = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.011, 0.011), brass);
  stem.position.x = 0.02;
  const t1 = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.011, 0.03), brass);
  t1.position.set(0.06, 0, 0.014);
  const t2 = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.011, 0.02), brass);
  t2.position.set(0.04, 0, 0.01);
  const tag = new THREE.Mesh(
    new THREE.BoxGeometry(0.05, 0.004, 0.035),
    new THREE.MeshStandardMaterial({ color: 0xcfc6a8, roughness: 1 })
  );
  tag.position.set(-0.11, -0.004, 0.03);
  [ring, stem, t1, t2, tag].forEach((m) => g.add(m));
  g.rotation.y = 0.6;
  g.scale.setScalar(scale);
  g.position.set(x, y, z);
  (buildTarget || worldGroup).add(g);
}

// The flashlight in Maria's hand: bottom right of the view, glows when on.
const held = buildFlashlightModel(true);
const heldFlashlight = held.group;
const heldLensMat = held.lensMat;
heldFlashlight.position.set(0.17, -0.15, -0.34);
heldFlashlight.rotation.set(0.04, 0.12, 0);
heldFlashlight.visible = false;
camera.add(heldFlashlight);

function buildAxeGroup(withHand) {
  // a fire axe: long grained handle, wrapped grip, heavy curved head with a bright edge and a back spike
  const g = new THREE.Group();
  const wood = new THREE.MeshStandardMaterial({ color: 0x4a2c16, roughness: 0.8 });
  const grip = new THREE.MeshStandardMaterial({ color: 0x15110e, roughness: 1 });
  const iron = new THREE.MeshStandardMaterial({ color: 0x3a3d42, roughness: 0.45, metalness: 0.8 });
  const edge = new THREE.MeshStandardMaterial({ color: 0xdfe6ec, roughness: 0.2, metalness: 0.9, emissive: 0x20262c });
  const gore = new THREE.MeshStandardMaterial({ color: 0x5a0a0a, roughness: 0.6 });
  const part = (geo, mat, x, y, z, rz) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    if (rz) m.rotation.z = rz;
    g.add(m);
    return m;
  };
  const handle = part(new THREE.CylinderGeometry(0.022, 0.03, 0.86, 8), wood, -0.02, 0, 0, Math.PI / 2);
  for (let i = 0; i < 5; i++) part(new THREE.CylinderGeometry(0.034, 0.034, 0.025, 8), grip, -0.3 + i * 0.045, 0, 0, Math.PI / 2); // wrapped grip
  part(new THREE.SphereGeometry(0.04, 8, 6), iron, -0.45, 0, 0); // pommel
  part(new THREE.BoxGeometry(0.1, 0.07, 0.07), iron, 0.4, 0, 0); // socket where the head sits
  for (let i = 0; i < 6; i++) {
    // the blade fans out and curves towards the edge
    const w = 0.07 + i * 0.022;
    part(new THREE.BoxGeometry(w, 0.026, 0.045), iron, 0.4 + (i > 3 ? 0.012 * (i - 3) : 0), 0, 0.055 + i * 0.043);
  }
  part(new THREE.BoxGeometry(0.2, 0.014, 0.02), edge, 0.436, 0, 0.3); // the bright edge
  part(new THREE.BoxGeometry(0.1, 0.03, 0.012), gore, 0.43, 0.001, 0.275); // dried blood on it
  part(new THREE.BoxGeometry(0.07, 0.02, 0.02), gore, 0.27, 0, 0.0).rotation.y = 0.4;
  const spike = part(new THREE.ConeGeometry(0.022, 0.2, 6), iron, 0.4, 0, -0.14); // back spike
  spike.rotation.x = -Math.PI / 2;
  if (withHand) addViewHand(g, "axe", 1200);
  return g;
}
const heldAxe = buildAxeGroup(true);
heldAxe.position.set(0.22, -0.2, -0.45);
heldAxe.rotation.set(0.5, 1.2, 0.9);
heldAxe.scale.setScalar(0.7);
heldAxe.visible = false;
camera.add(heldAxe);
let heldBobTime = 0, heldStride = 0, heldRaise = 1, posedItem = null, restrainedHands = null;

// The night sky: scattered stars and a pale moon (never fogged).
(function buildSky() {
  const n = 260;
  const pos = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const th = Math.random() * Math.PI * 2;
    const ph = Math.acos(0.12 + Math.random() * 0.88);
    pos[i * 3] = 10.5 + Math.sin(ph) * Math.cos(th) * 90;
    pos[i * 3 + 1] = Math.cos(ph) * 90;
    pos[i * 3 + 2] = 10 + Math.sin(ph) * Math.sin(th) * 90;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  scene.add(new THREE.Points(geo, new THREE.PointsMaterial({ color: 0xcfd8ff, size: 1.8, sizeAttenuation: false, fog: false })));
  const moon = new THREE.Mesh(new THREE.CircleGeometry(5, 32), new THREE.MeshBasicMaterial({ color: 0xdde4f0, fog: false }));
  moon.position.set(32, 42, 62);
  moon.lookAt(10.5, 1.5, 10);
  const halo = new THREE.Mesh(
    new THREE.CircleGeometry(10, 32),
    new THREE.MeshBasicMaterial({ color: 0x8899bb, transparent: true, opacity: 0.14, fog: false, depthWrite: false })
  );
  halo.position.set(0, 0, -0.2);
  moon.add(halo);
  scene.add(moon);
})();

// The axe swing: wind up, chop across and down, recover.
const AXE_REST = { p: [0.22, -0.2, -0.45], r: [0.5, 1.2, 0.9] };
const AXE_WIND = { p: [0.3, 0.12, -0.32], r: [0.2, 1.1, 2.3] };
const AXE_HIT = { p: [-0.05, -0.34, -0.7], r: [1.0, 1.35, -0.55] };
const AXE_FOLLOW = { p: [-0.12, -0.38, -0.63], r: [1.16, 1.44, -0.72] };
const SWING_TIME = { wind: 0.22, hit: 0.14, back: 0.3 };
function swingAxe() {
  if (state.hiding || state.flags.capturePhase === "bound") return;
  if (state.phase !== "explore" || state.activeNpc || state.transition || state.flags.tut === "open") return;
  if (state.held !== "axe" || !state.inventory.axe || state.swing) return;
  state.swing = { t: 0, hit: false };
  emitHunterNoise(yawObject.position.x, yawObject.position.z, 8, "axe");
  state.flags.axeSwung = true;
  playClick();
}
function mixPose(a, b, k) {
  return { p: a.p.map((v, i) => v + (b.p[i] - v) * k), r: a.r.map((v, i) => v + (b.r[i] - v) * k) };
}
function updateSwing(dt) {
  const s = state.swing;
  if (!s) return;
  s.t += dt;
  const { wind, hit, back } = SWING_TIME;
  let pose;
  if (s.t < wind) {
    const k = s.t / wind;
    pose = mixPose(AXE_REST, AXE_WIND, k * k * (3 - 2 * k));
  } else if (s.t < wind + hit) {
    if (!s.whoosh) {
      s.whoosh = true;
      playWhoosh();
    }
    const k = (s.t - wind) / hit;
    pose = mixPose(AXE_WIND, AXE_HIT, k * k);
  } else {
    if (!s.hit) {
      s.hit = true;
      swingImpact();
    }
    const k = Math.min(1, (s.t - wind - hit) / back);
    if (k < 0.24) {
      pose = mixPose(AXE_HIT, AXE_FOLLOW, Math.sin(k / 0.24 * Math.PI / 2));
    } else {
      const recover = (k - 0.24) / 0.76;
      pose = mixPose(AXE_FOLLOW, AXE_REST, recover * recover * (3 - 2 * recover));
    }
  }
  heldAxe.position.set(...pose.p);
  heldAxe.rotation.set(...pose.r);
  if (s.t >= wind + hit + back) {
    state.swing = null;
    heldAxe.position.set(...AXE_REST.p);
    heldAxe.rotation.set(...AXE_REST.r);
  }
}
// What the blade hits at the bottom of the swing: boards if they're right in front of you.
function swingImpact() {
  if (strikeJohn()) return;
  if (hitHusk()) return;
  const p = yawObject.position;
  const boards = HOTSPOTS.find((h) => h.id === "boards");
  const fx = -Math.sin(yawObject.rotation.y);
  const fz = -Math.cos(yawObject.rotation.y);
  const bx = boards ? boards.x - p.x : 0;
  const bz = boards ? boards.y - p.z : 0;
  const bd = Math.hypot(bx, bz) || 1;
  if (boards && !state.flags.boardsChopped && bd < 1.7 && (bx * fx + bz * fz) / bd > 0.5) {
    state.flags.boardsChopped = true;
    playWoodCrack();
    afterGameplay(playWoodCrack, 240);
    afterGameplay(playWoodCrack, 520);
    afterGameplay(() => buildWorld(), 600);
  } else {
    // a dull thud into the air or a wall
    playFootstep(false);
  }
}

function updateHeldFlashlight(dt) {
  const bound = state.flags.capturePhase === "bound" && !state.transition;
  if (bound && !restrainedHands) {
    restrainedHands = new THREE.Group();
    const sleeve = new THREE.MeshStandardMaterial({ color: 0x383e3a, roughness: 0.92 });
    const skin = new THREE.MeshStandardMaterial({ color: 0xac8a73, roughness: 0.85 });
    const fabric = new THREE.MeshStandardMaterial({ color: 0x956a49, roughness: 0.95 });
    for (const side of [-1, 1]) {
      const forearm = new THREE.Mesh(new THREE.CapsuleGeometry(0.044, 0.14, 4, 8), sleeve);
      forearm.position.set(side * 0.068, -0.285, -0.29);
      forearm.rotation.x = 1.13;
      forearm.rotation.z = -side * 0.2;
      const fist = new THREE.Mesh(new THREE.SphereGeometry(0.043, 10, 8), skin);
      fist.scale.set(0.85, 0.72, 1.25);
      fist.position.set(side * 0.044, -0.25, -0.41);
      restrainedHands.add(forearm, fist);
    }
    const strap = new THREE.Mesh(new THREE.BoxGeometry(0.184, 0.068, 0.045), fabric);
    strap.position.set(0, -0.27, -0.365);
    restrainedHands.add(strap);
    camera.add(restrainedHands);
  }
  if (restrainedHands) restrainedHands.visible = bound;
  if (state.hiding || state.reach || state.flags.capturePhase === "bound") {
    heldAxe.visible = heldFlashlight.visible = false;
    posedItem = null;
    return;
  }
  heldAxe.visible = state.held === "axe" && !!state.inventory.axe;
  heldFlashlight.visible = state.held === "flashlight" && !!state.inventory.flashlight;
  if (!heldAxe.visible) state.swing = null;
  const item = heldAxe.visible ? heldAxe : heldFlashlight.visible ? heldFlashlight : null;
  if (posedItem !== item) {
    posedItem = item;
    heldRaise = 0;
  }
  if (!item) return;

  // The same stride clock drives the camera, footsteps and hands, including with a controller.
  heldRaise = Math.min(1, heldRaise + dt / 0.22);
  heldBobTime += dt * 1.6;
  const pace = Math.min(1.5, Math.hypot(moveVX, moveVZ) / MOVE_SPEED);
  heldStride += (pace - heldStride) * (1 - Math.exp(-dt * 12));
  const motion = state.settings.shake === false ? 0.45 : 1;
  const step = Math.sin(bobPhase - 0.32) * heldStride * motion;
  const drop = Math.cos(bobPhase * 2 - 0.64) * heldStride * motion;
  const breath = Math.sin(heldBobTime) * 0.002;
  const raise = heldRaise * heldRaise * (3 - 2 * heldRaise);
  const equipDrop = (1 - raise) * (state.settings.shake === false ? 0.055 : 0.13);

  if (heldAxe.visible) {
    if (state.swing) {
      updateSwing(dt);
    } else {
      heldAxe.position.set(AXE_REST.p[0] + step * 0.009, AXE_REST.p[1] + drop * 0.012 + breath - equipDrop, AXE_REST.p[2] + drop * 0.007);
      heldAxe.rotation.set(AXE_REST.r[0] + drop * 0.045 + equipDrop, AXE_REST.r[1] - swayX * 0.26 * motion, AXE_REST.r[2] + step * 0.04);
    }
    return;
  }

  heldFlashlight.position.set(0.17 + step * 0.009, -0.15 + drop * 0.009 + breath - equipDrop, -0.34 + drop * 0.006);
  heldFlashlight.rotation.set(0.04 + swayY * 0.33 * motion + drop * 0.018 - equipDrop,
    0.12 - swayX * 0.4 * motion, step * 0.032);
  const k = Math.max(0, Math.min(1, flashlightCurrentIntensity / FLASHLIGHT_MAX_INTENSITY));
  heldLensMat.color.setRGB(0.16 + 0.84 * k, 0.2 + 0.77 * k, 0.21 + 0.55 * k);
}
// Furniture you can't walk through: axis-aligned footprints registered while the world is built.
let solids = [];
function addSolid(cx, cz, w, d) {
  solids.push({ minX: cx - w / 2, maxX: cx + w / 2, minZ: cz - d / 2, maxZ: cz + d / 2 });
}
let entityBlock = []; // rectangles the creature won't path through (stairs)
// ---- real stairs: floor height under the player ----
function stairAt(x, z) {
  return STAIRS.find((s) => x >= s.x0 && x < s.x1 && (z - s.z1) * (z - s.z0) <= 0);
}
function floorHeight(x, z) {
  const s = stairAt(x, z);
  if (!s) return 0;
  const t = Math.min(1, Math.max(0, (s.z0 - z) / (s.z0 - s.z1)));
  return (s.rise * Math.min(STAIR_STEPS, Math.floor(t * STAIR_STEPS) + 1)) / STAIR_STEPS;
}
let doorPivots = {}; // id -> hinge group, set in buildWorld(); drives the swing animation
let upstairsTvScreen = null;
let elevPanels = [];
let elevLight = null;
let elevLightMat = null;
let elevLightTimer = 0;
let elevAnim = null; // seconds into the door-opening sequence
let staffSignMat = null;
let staffHaloMat = null;
let staffSignLight = null;
const STAFF_SIGN_LEVEL = 0.9;
let staffSignTimer = 0;
let deskBulbMat = null;
const DESK_LAMP_LEVEL = 0.6;
let deskLampFlickerLeft = 0;
let deskLampNextFlicker = 6;
let flickerLights = []; // {light, base} lights that stutter (emergency bulbs, boiler glow)
let swayers = []; // hanging chains
let flies = []; // flies round the staff-room drain
let scareActive = []; // pop-out apparitions in flight
let scareBlackout = 0;
let husks = [];
let deskLamp = null; // set in buildWorld(); flickers in the game loop
let deskLampFlickerTimer = 0;

let postFX = null; // bloom / light shafts / lens dirt pass (null = plain rendering)
let frameNeedsRender = true;
function resizeRenderer() {
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  if (postFX) postFX.resize();
  frameNeedsRender = true;
}
resizeRenderer();
window.addEventListener("resize", resizeRenderer);

// ---- textures (procedurally generated, no image files needed) -----------------

const TEXTURE_SIZE = 128;

// Handwritten paper: seeded jitter per letter, ink fade, and {scribbled-out} words nobody can read.
function drawPaper(c, text, sloppy, seed) {
  // A page from a notebook (or a torn sheet from a pad) written on in ballpoint. One person's hand:
  // neat and calm early on, frantic and wrong later.
  const w = (c.width = 512);
  const h = (c.height = 640);
  const ctx = c.getContext("2d");
  let s = seed * 9301 + 49297;
  const r = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  const ruled = seed % 3 !== 0; // lined notebook page, otherwise a plain sheet
  // paper
  const base = ctx.createLinearGradient(0, 0, w, h);
  base.addColorStop(0, ruled ? "#e9e4d0" : "#e6dfc8");
  base.addColorStop(1, ruled ? "#d8cfb4" : "#d6ccb0");
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, w, h);
  for (let i = 0; i < 320; i++) { // paper fibres
    ctx.strokeStyle = `rgba(110,90,60,${0.03 + r() * 0.05})`;
    ctx.lineWidth = 1;
    const x = r() * w, y = r() * h;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + (r() - 0.5) * 14, y + (r() - 0.5) * 14);
    ctx.stroke();
  }
  for (let i = 0; i < 5; i++) { // age blotches
    ctx.fillStyle = `rgba(130,100,50,${0.03 + r() * 0.05})`;
    ctx.beginPath();
    ctx.arc(r() * w, r() * h, 40 + r() * 90, 0, 6.3);
    ctx.fill();
  }
  const firstLine = 98;
  const step = 52;
  if (ruled) {
    ctx.strokeStyle = "rgba(80,115,170,0.38)";
    ctx.lineWidth = 1.5;
    for (let y = firstLine + 6; y < h - 20; y += step) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y + 0.6);
      ctx.stroke();
    }
    ctx.strokeStyle = "rgba(170,60,60,0.5)"; // margin
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(66, 0);
    ctx.lineTo(66, h);
    ctx.stroke();
    for (let y = 70; y < h; y += 150) { // binder holes
      ctx.fillStyle = "rgba(40,34,26,0.75)";
      ctx.beginPath();
      ctx.arc(24, y, 9, 0, 6.3);
      ctx.fill();
      ctx.strokeStyle = "rgba(0,0,0,0.25)";
      ctx.lineWidth = 3;
      ctx.stroke();
    }
  }
  const fy = h * (0.48 + r() * 0.06); // the fold
  ctx.fillStyle = "rgba(0,0,0,0.09)";
  ctx.fillRect(0, fy, w, 2);
  ctx.fillStyle = "rgba(255,255,255,0.35)";
  ctx.fillRect(0, fy + 2, w, 2);
  const fx = w * (0.5 + (r() - 0.5) * 0.08);
  ctx.fillStyle = "rgba(0,0,0,0.05)";
  ctx.fillRect(fx, 0, 2, h);
  if (r() < 0.45) { // a coffee ring
    ctx.strokeStyle = "rgba(100,64,28,0.22)";
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.arc(w * (0.55 + r() * 0.3), h * (0.7 + r() * 0.2), 36 + r() * 10, 0.3, 5.6);
    ctx.stroke();
  }
  const edge = ctx.createRadialGradient(w / 2, h / 2, h * 0.35, w / 2, h / 2, h * 0.75);
  edge.addColorStop(0, "rgba(60,40,10,0)");
  edge.addColorStop(1, "rgba(60,40,10,0.3)");
  ctx.fillStyle = edge; // (edge ring removed: no dark border round the page)
  void edge;

  // handwriting
  const size = 46 - Math.min(sloppy, 1.8) * 5;
  const fam = '"Reenie Beanie","Nothing You Could Do","Segoe Script","Bradley Hand",cursive';
  ctx.textBaseline = "alphabetic";
  const ink = sloppy < 0.3 ? "#1c2340" : sloppy < 1 ? "#1a1c2a" : "#0e0d12";
  const neat = sloppy < 0.3;
  const left = ruled ? 78 : 40;
  let y = firstLine + (ruled ? 0 : r() * 10);
  text.split("\n").forEach((line, li) => {
    // shrink long lines so they stay on the page
    ctx.font = `${size}px ${fam}`;
    const plain = line.replace(/[{}]/g, "");
    const wide = ctx.measureText(plain).width * (1 + sloppy * 0.16) + plain.split(" ").length * size * 0.32;
    const sz = size * Math.min(1, (w - left - 26) / wide);
    ctx.font = `${sz}px ${fam}`;
    let x = left + r() * (neat ? 4 : 14) + (li > 0 ? sloppy * (r() - 0.3) * 8 : 0);
    const drift = (r() - 0.5) * sloppy * 0.05; // the line wanders uphill/downhill
    const startX = x;
    const heavy = sloppy > 1.1 && r() < 0.5;
    (line.match(/\{[^}]*\}|\S+/g) || []).forEach((tok) => {
      const bad = tok[0] === "{";
      const word = bad ? tok.slice(1, -1) : tok;
      if (bad) {
        // a word scribbled out so hard it tears the paper
        const len = Math.max(3, word.length) * sz * 0.34;
        ctx.strokeStyle = ink;
        ctx.lineWidth = 2 + r() * 2.5;
        ctx.beginPath();
        ctx.moveTo(x, y - sz * 0.3);
        for (let i = 1; i <= 11; i++) ctx.lineTo(x + (len * i) / 11, y - sz * 0.3 + (i % 2 ? -1 : 1) * sz * (0.1 + r() * 0.32));
        ctx.stroke();
        x += len;
      } else if (neat) {
        ctx.save();
        ctx.translate(x, y + (x - startX) * drift);
        ctx.rotate((r() - 0.5) * 0.02);
        ctx.fillStyle = ink;
        ctx.globalAlpha = 0.92;
        ctx.fillText(word, 0, 0);
        ctx.restore();
        x += ctx.measureText(word).width;
      } else {
        for (const ch of word) {
          ctx.save();
          const big = heavy ? 1 + r() * 0.4 : 1;
          ctx.translate(x, y + (r() - 0.5) * sloppy * 9 + (x - startX) * drift);
          ctx.rotate((r() - 0.5) * sloppy * 0.5);
          ctx.scale(big, big);
          ctx.globalAlpha = 1 - sloppy * r() * 0.3;
          ctx.fillStyle = ink;
          ctx.fillText(ch, 0, 0);
          if (sloppy > 0.8 && r() < 0.25) ctx.fillText(ch, 1.4, 1.2); // pressing too hard, doubling the stroke
          ctx.restore();
          x += (ctx.measureText(ch).width || sz * 0.4) * big * (0.92 + r() * 0.12 * (1 + sloppy));
        }
      }
      x += sz * 0.32;
    });
    y += step + (ruled ? (r() - 0.5) * sloppy * 4 : r() * sloppy * 10);
  });
  ctx.globalAlpha = 1;
  // creepier as it gets worse: smudges, drips, scratches
  if (sloppy > 0.6) {
    ctx.fillStyle = "rgba(20,20,40,0.2)";
    ctx.beginPath();
    ctx.ellipse(w * (0.55 + r() * 0.3), h * (0.65 + r() * 0.2), 22 + r() * 18, 14 + r() * 10, r(), 0, 6.3);
    ctx.fill();
  }
  if (sloppy > 1.0) {
    ctx.fillStyle = "rgba(90,12,10,0.55)";
    for (let i = 0; i < 3; i++) {
      const dx = w * (0.15 + r() * 0.7), dy = h * (0.2 + r() * 0.5), dl = 20 + r() * 70;
      ctx.beginPath();
      ctx.moveTo(dx, dy);
      ctx.lineTo(dx + 4, dy);
      ctx.lineTo(dx + 3, dy + dl);
      ctx.lineTo(dx + 1, dy + dl);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(dx + 2, dy + dl + 1, 3.2, 0, 6.3);
      ctx.fill();
    }
  }
  if (sloppy > 1.5) {
    for (let i = 0; i < 40; i++) { // scratched through the sheet
      ctx.strokeStyle = `rgba(30,20,20,${0.1 + r() * 0.2})`;
      ctx.lineWidth = 1 + r();
      const x = 30 + r() * (w - 60);
      ctx.beginPath();
      ctx.moveTo(x, h - 40 - r() * 90);
      ctx.lineTo(x + (r() - 0.5) * 20, h - 10);
      ctx.stroke();
    }
  }
  // the top edge is torn out of a pad (cleared, so the table shows through); tape on some
  ctx.globalCompositeOperation = "destination-out";
  ctx.beginPath();
  ctx.moveTo(0, 0);
  for (let x = 0; x <= w; x += 8) ctx.lineTo(x, 4 + r() * 9);
  ctx.lineTo(w, 0);
  ctx.fill();
  ctx.globalCompositeOperation = "source-over";
  if (r() < 0.35) {
    ctx.save();
    ctx.translate(w * (r() < 0.5 ? 0.12 : 0.88), 18);
    ctx.rotate((r() - 0.5) * 0.8);
    ctx.fillStyle = "rgba(220,210,160,0.55)";
    ctx.fillRect(-34, -12, 68, 26);
    ctx.restore();
  }
  return c;
}

function makeThreeTexture(canvasEl) {
  const tex = new THREE.CanvasTexture(canvasEl);
  tex.magFilter = THREE.NearestFilter; // crisp, no blur
  tex.minFilter = THREE.NearestFilter;
  return tex;
}

function createInteriorWallTexture() {
  const c = document.createElement("canvas");
  c.width = TEXTURE_SIZE;
  c.height = TEXTURE_SIZE;
  const t = c.getContext("2d");
  t.fillStyle = "#141010";
  t.fillRect(0, 0, TEXTURE_SIZE, TEXTURE_SIZE);
  const brickW = 32;
  const brickH = 16;
  for (let y = 0; y < TEXTURE_SIZE; y += brickH) {
    const offset = (y / brickH) % 2 === 0 ? 0 : brickW / 2;
    for (let x = -brickW; x < TEXTURE_SIZE + brickW; x += brickW) {
      const shade = 42 + Math.floor(Math.random() * 16);
      t.fillStyle = `rgb(${shade + 16}, ${shade + 9}, ${shade})`;
      t.fillRect(x + offset + 1, y + 1, brickW - 2, brickH - 2);
    }
  }
  for (let i = 0; i < 7; i++) {
    t.fillStyle = `rgba(15, 10, 10, ${0.15 + Math.random() * 0.25})`;
    t.beginPath();
    t.arc(Math.random() * TEXTURE_SIZE, Math.random() * TEXTURE_SIZE, 8 + Math.random() * 18, 0, Math.PI * 2);
    t.fill();
  }
  return c;
}

function createExteriorWallTexture() {
  const c = document.createElement("canvas");
  c.width = TEXTURE_SIZE;
  c.height = TEXTURE_SIZE;
  const t = c.getContext("2d");
  t.fillStyle = "#26302a";
  t.fillRect(0, 0, TEXTURE_SIZE, TEXTURE_SIZE);
  const panel = 64;
  for (let y = 0; y < TEXTURE_SIZE; y += panel) {
    for (let x = 0; x < TEXTURE_SIZE; x += panel) {
      const shade = 28 + Math.floor(Math.random() * 10);
      t.fillStyle = `rgb(${shade + 8}, ${shade + 12}, ${shade + 9})`;
      t.fillRect(x + 2, y + 2, panel - 4, panel - 4);
    }
  }
  for (let i = 0; i < 5; i++) {
    t.fillStyle = `rgba(10, 14, 11, ${0.15 + Math.random() * 0.2})`;
    t.fillRect(Math.random() * TEXTURE_SIZE, 0, 4 + Math.random() * 6, TEXTURE_SIZE);
  }
  const winW = 22;
  const winH = 18;
  [[20, 12], [76, 12], [20, 68], [76, 68]].forEach(([wx, wy]) => {
    const lit = Math.random() < 0.4;
    t.fillStyle = lit ? "rgba(255, 195, 110, 0.65)" : "rgba(8, 10, 10, 0.8)";
    t.fillRect(wx, wy, winW, winH);
    t.strokeStyle = "rgba(15, 18, 15, 0.7)";
    t.lineWidth = 2;
    t.strokeRect(wx, wy, winW, winH);
  });
  return c;
}

// Every door in the building: the front door plus the interior doors.
function doorList() {
  return [Object.assign({ isFront: true }, FRONT_DOOR)].concat(DOORS);
}
function isDoorOpen(door) {
  return door.isFront ? state.frontDoorOpen : !!state.doorsOpen[door.id];
}
function isServiceDoorLatched(door) {
  return !!door.latchFromRoom && !state.flags.groundServiceUnlatched;
}
function doorAtCell(col, row) {
  return doorList().find((d) => Math.floor(d.x) === col && Math.floor(d.y) === row) || null;
}

function createDoorTexture(plate = FRONT_DOOR.plateNumber, base = "#7c847a") {
  const c = document.createElement("canvas");
  c.width = TEXTURE_SIZE;
  c.height = TEXTURE_SIZE;
  const t = c.getContext("2d");
  const S = TEXTURE_SIZE;
  t.fillStyle = base;
  t.fillRect(0, 0, S, S);
  if (plate) {
    t.fillStyle = "rgba(20, 20, 16, 0.85)";
    t.font = `${Math.max(6, S * 0.06)}px "Courier New", monospace`;
    t.textAlign = "center";
    t.textBaseline = "top";
    t.fillText(plate, S / 2, S * 0.02);
  }
  const winX = S * 0.16;
  const winY = S * 0.08;
  const winW = S * 0.68;
  const winH = S * 0.26;
  t.fillStyle = "rgba(195, 210, 200, 0.6)";
  t.fillRect(winX, winY, winW, winH);
  t.strokeStyle = "rgba(35, 38, 33, 0.9)";
  t.lineWidth = 2;
  t.strokeRect(winX, winY, winW, winH);
  t.beginPath();
  t.moveTo(winX + winW / 2, winY);
  t.lineTo(winX + winW / 2, winY + winH);
  t.moveTo(winX, winY + winH / 3);
  t.lineTo(winX + winW, winY + winH / 3);
  t.moveTo(winX, winY + (winH * 2) / 3);
  t.lineTo(winX + winW, winY + (winH * 2) / 3);
  t.stroke();
  const dividerY = S * 0.4;
  t.fillStyle = "rgba(40, 42, 36, 0.65)";
  t.fillRect(0, dividerY, S, S * 0.02);
  const medX = S / 2;
  const medY = S * 0.66;
  const medR = S * 0.14;
  t.strokeStyle = "rgba(20, 20, 18, 0.9)";
  t.lineWidth = 2;
  t.beginPath();
  t.arc(medX, medY, medR, 0, Math.PI * 2);
  t.stroke();
  [0, 1, 2, 3].forEach((i) => {
    const angle = (Math.PI / 2) * i + Math.PI / 4;
    const cx = medX + Math.cos(angle) * medR * 1.3;
    const cy = medY + Math.sin(angle) * medR * 1.3;
    t.beginPath();
    t.arc(cx, cy, medR * 0.35, 0, Math.PI * 1.5);
    t.stroke();
  });
  t.fillStyle = "#9a9484";
  t.fillRect(S * 0.62, S * 0.58, S * 0.05, S * 0.09);
  return c;
}

// Door textures are drawn on a square canvas but shown on a 0.85 x 2.55 door,
// so anything drawn is stretched 3x vertically. These helpers compensate.
function ell(t, cx, cy, rx) {
  t.beginPath();
  t.ellipse(cx, cy, rx, rx / 3, 0, 0, Math.PI * 2);
}
function flatText(t, text, cx, cy, size, color) {
  t.save();
  t.translate(cx, cy);
  t.scale(1, 1 / 3);
  t.fillStyle = color;
  t.font = `bold ${size}px "Courier New", monospace`;
  t.textAlign = "center";
  t.textBaseline = "middle";
  t.fillText(text, 0, 0);
  t.restore();
}

function createStyledDoorTexture(style, plate, base, back) {
  if (style === "panelka") return createDoorTexture(back ? "" : plate, base);
  if (style === "wood") style = "wood4";
  const S = TEXTURE_SIZE;
  const c = document.createElement("canvas");
  c.width = S;
  c.height = S;
  const t = c.getContext("2d");
  t.fillStyle = base;
  t.fillRect(0, 0, S, S);
  const shade = (x, y, w, h, a) => {
    t.fillStyle = a > 0 ? `rgba(255,255,255,${a})` : `rgba(0,0,0,${-a})`;
    t.fillRect(x * S, y * S, w * S, h * S);
  };
  const raised = (x, y, w, h) => {
    shade(x, y, w, h, -0.28);
    shade(x + 0.02, y + 0.012, w - 0.04, h - 0.024, 0.08);
  };
  const grain = (n, a) => {
    for (let i = 0; i < n; i++) shade(Math.random(), Math.random() * 0.4, 0.004, 0.3 + Math.random() * 0.6, (Math.random() < 0.5 ? 1 : -1) * a);
  };
  const stiles = () => {
    shade(0, 0, 0.04, 1, -0.3);
    shade(0.96, 0, 0.04, 1, -0.3);
  };
  if (style === "wood4") {
    grain(40, 0.05);
    stiles();
    [[0.1, 0.07, 0.36, 0.34], [0.54, 0.07, 0.36, 0.34], [0.1, 0.5, 0.36, 0.42], [0.54, 0.5, 0.36, 0.42]].forEach((p) => raised(...p));
  } else if (style === "wood6") {
    grain(40, 0.05);
    stiles();
    [0.1, 0.54].forEach((x) => [[0.05, 0.22], [0.31, 0.22], [0.58, 0.34]].forEach(([y, h]) => raised(x, y, 0.36, h)));
  } else if (style === "flush") {
    grain(70, 0.035);
    stiles();
    shade(0, 0.5, 1, 0.012, -0.45);
    shade(0, 0.512, 1, 0.006, 0.12);
    shade(0.1, 0.1, 0.8, 0.012, -0.3);
    shade(0.1, 0.9, 0.8, 0.012, -0.3);
  } else if (style === "arch") {
    grain(50, 0.06);
    stiles();
    const arch = (inset, a) => {
      const x0 = S * (0.12 + inset);
      const x1 = S * (0.88 - inset);
      const rx = (x1 - x0) / 2;
      t.beginPath();
      t.moveTo(x0, S * (0.4 - inset * 0.4));
      t.lineTo(x0, S * 0.2);
      t.ellipse(S * 0.5, S * 0.2, rx, rx / 3, 0, Math.PI, Math.PI * 2);
      t.lineTo(x1, S * (0.4 - inset * 0.4));
      t.closePath();
      t.fillStyle = a;
      t.fill();
    };
    arch(0, "rgba(0,0,0,0.32)");
    arch(0.025, "rgba(255,255,255,0.07)");
    raised(0.12, 0.52, 0.76, 0.4);
  } else if (style === "entrance") {
    grain(60, 0.05);
    stiles();
    t.fillStyle = back ? "rgba(205,170,105,0.55)" : "rgba(70,98,86,0.72)";
    t.fillRect(S * 0.12, S * 0.06, S * 0.76, S * 0.42);
    shade(0.2, 0.06, 0.1, 0.42, 0.1); // a pale reflection across the glass
    t.strokeStyle = "rgba(8,10,8,0.95)";
    t.lineWidth = 3;
    t.strokeRect(S * 0.12, S * 0.06, S * 0.76, S * 0.42);
    t.lineWidth = 2;
    [1, 2, 3].forEach((i) => {
      t.beginPath();
      t.moveTo(S * (0.12 + 0.19 * i), S * 0.06);
      t.lineTo(S * (0.12 + 0.19 * i), S * 0.48);
      t.stroke();
    });
    [0.2, 0.34].forEach((y) => {
      t.beginPath();
      t.moveTo(S * 0.12, S * y);
      t.lineTo(S * 0.88, S * y);
      t.stroke();
    });
    raised(0.12, 0.56, 0.34, 0.34);
    raised(0.54, 0.56, 0.34, 0.34);
    t.fillStyle = "#b89a52";
    t.fillRect(S * 0.06, S * 0.93, S * 0.88, S * 0.045);
  } else if (style === "hall") {
    grain(30, 0.04);
    shade(0.14, 0.07, 0.72, 0.38, back ? 0.2 : 0.28); // frosted glass
    t.strokeStyle = "rgba(20,16,12,0.9)";
    t.lineWidth = 2;
    t.strokeRect(S * 0.14, S * 0.07, S * 0.72, S * 0.38);
    t.beginPath();
    t.moveTo(S * 0.5, S * 0.07);
    t.lineTo(S * 0.5, S * 0.45);
    t.moveTo(S * 0.14, S * 0.26);
    t.lineTo(S * 0.86, S * 0.26);
    t.stroke();
    raised(0.14, 0.55, 0.72, 0.36);
  } else if (style === "metal") {
    for (let i = 0; i < 14; i++) shade(0, i / 14, 1, 0.012, -0.25);
    shade(0, 0, 0.03, 1, -0.3);
    shade(0.97, 0, 0.03, 1, -0.3);
    if (!back) {
      flatText(t, "STAFF", S * 0.5, S * 0.26, S * 0.22, "rgba(15,15,15,0.8)");
      flatText(t, "ONLY", S * 0.5, S * 0.34, S * 0.22, "rgba(15,15,15,0.8)");
    }
    for (let i = 0; i < 10; i++) {
      t.fillStyle = i % 2 ? "#151512" : "#b99a2a";
      t.fillRect(S * i * 0.1, S * 0.92, S * 0.1, S * 0.05);
    }
  } else if (style === "fire") {
    grain(20, 0.04);
    shade(0.22, 0.08, 0.56, 0.2, 0.3);
    t.strokeStyle = "rgba(10,20,14,0.9)";
    t.lineWidth = 2;
    t.strokeRect(S * 0.22, S * 0.08, S * 0.56, S * 0.2);
    for (let i = 1; i < 4; i++) {
      t.beginPath();
      t.moveTo(S * (0.22 + 0.14 * i), S * 0.08);
      t.lineTo(S * (0.22 + 0.14 * i), S * 0.28);
      t.stroke();
    }
    shade(0, 0, 0.03, 1, -0.3);
    shade(0.97, 0, 0.03, 1, -0.3);
    if (!back) flatText(t, "STAIRS", S * 0.5, S * 0.4, S * 0.2, "rgba(225,225,215,0.85)");
  } else if (style === "elevator") {
    for (let i = 0; i < 40; i++) shade(Math.random(), 0, 0.006, 1, Math.random() < 0.5 ? 0.06 : -0.06);
    shade(0.49, 0, 0.02, 1, -0.55);
  }
  return c;
}

const interiorWallTexture = makeThreeTexture(createInteriorWallTexture());
const exteriorWallTexture = makeThreeTexture(createExteriorWallTexture());
// Tall street-side walls repeat the exterior texture once per storey.
const facadeTexture = makeThreeTexture(createExteriorWallTexture());
facadeTexture.wrapS = THREE.RepeatWrapping;
facadeTexture.wrapT = THREE.RepeatWrapping;
facadeTexture.repeat.set(1, 3);
// The lobby side of the facade row is 9 tall, so its wall texture repeats per storey too.
const lobbyWallTexture = makeThreeTexture(createInteriorWallTexture());
lobbyWallTexture.wrapS = THREE.RepeatWrapping;
lobbyWallTexture.wrapT = THREE.RepeatWrapping;
lobbyWallTexture.repeat.set(1, 3);
const doorTexture = makeThreeTexture(createDoorTexture());
const doorTextures = { frontDoor: makeThreeTexture(createStyledDoorTexture(FRONT_DOOR.style, "", FRONT_DOOR.baseColor, false)) };
const fixtureTextures = {};
const doorBackTextures = { frontDoor: makeThreeTexture(createStyledDoorTexture(FRONT_DOOR.style, "", FRONT_DOOR.baseColor, true)) };
DOORS.forEach((d) => {
  doorTextures[d.id] = makeThreeTexture(createStyledDoorTexture(d.style, d.plate, d.baseColor, false));
  doorBackTextures[d.id] = makeThreeTexture(createStyledDoorTexture(d.style, d.plate, d.baseColor, true));
});

function makeColorTexture(hex) {
  const c = document.createElement("canvas");
  c.width = 8;
  c.height = 8;
  const t = c.getContext("2d");
  t.fillStyle = hex;
  t.fillRect(0, 0, 8, 8);
  return makeThreeTexture(c);
}

// ---- outdoors: road behind you, curb, trees, lamps, parked cars ----------------

let brokenLamp = null;
let brokenLampTimer = 0;
let brokenLampLevel = 1;

function updateBrokenLamp(dt) {
  if (!brokenLamp) return;
  brokenLampTimer -= dt;
  if (brokenLampTimer <= 0) {
    brokenLampLevel = Math.random() < 0.55 ? 1 : 0.06;
    brokenLampTimer = brokenLampLevel === 1 ? 0.2 + Math.random() * 1.8 : 0.04 + Math.random() * 0.12;
  }
  brokenLamp.intensity = 1.3 * brokenLampLevel;
}

function addTree(x, z, s, bare) {
  const wood = 0x2a1f16;
  const trunk = new THREE.Mesh(
    new THREE.CylinderGeometry(0.1 * s, 0.17 * s, 2.4 * s, 7),
    new THREE.MeshStandardMaterial({ color: wood, roughness: 1 })
  );
  trunk.position.set(x, 1.2 * s, z);
  worldGroup.add(trunk);
  if (!bare) {
    const leaf = new THREE.MeshStandardMaterial({ color: 0x15281a, roughness: 1 });
    [[0.95, 1.7, 2.3], [0.72, 1.4, 3.2], [0.45, 1.1, 4.0]].forEach(([r, h, y]) => {
      const cone = new THREE.Mesh(new THREE.ConeGeometry(r * s, h * s, 8), leaf);
      cone.position.set(x, y * s, z);
      worldGroup.add(cone);
    });
  } else {
    [[0.7, 0.4, 0.2], [-0.8, -0.35, 1.5], [0.5, 0.25, 3.0], [-0.55, -0.3, 4.2]].forEach(([tz, dx, ry]) => {
      const br = addBox(0.07 * s, 1.3 * s, 0.07 * s, x + dx * s, 2.6 * s, z, wood);
      br.rotation.z = tz;
      br.rotation.y = ry;
    });
  }
}

// A parked car, long side along X, front toward +X.
function addCar(x, z, rotY, color) {
  const g = new THREE.Group();
  const paint = new THREE.MeshStandardMaterial({ color, roughness: 0.45, metalness: 0.5 });
  const glass = new THREE.MeshStandardMaterial({ color: 0x0d1317, roughness: 0.15, metalness: 0.6 });
  const black = new THREE.MeshStandardMaterial({ color: 0x0a0a0a, roughness: 0.9 });
  const part = (geo, mat, px, py, pz, rx) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(px, py, pz);
    if (rx) m.rotation.x = rx;
    g.add(m);
    return m;
  };
  part(new THREE.BoxGeometry(4.2, 0.55, 1.8), paint, 0, 0.62, 0);
  part(new THREE.BoxGeometry(2.2, 0.5, 1.55), paint, -0.2, 1.14, 0);
  part(new THREE.BoxGeometry(2.24, 0.3, 1.59), glass, -0.2, 1.16, 0);
  [[1.3, 0.9], [1.3, -0.9], [-1.3, 0.9], [-1.3, -0.9]].forEach(([wx, wz]) =>
    part(new THREE.CylinderGeometry(0.33, 0.33, 0.24, 14), black, wx, 0.33, wz, Math.PI / 2)
  );
  const head = new THREE.MeshBasicMaterial({ color: 0x6c6c52 });
  const tail = new THREE.MeshBasicMaterial({ color: 0x5a0e0e });
  [0.6, -0.6].forEach((lz) => {
    part(new THREE.BoxGeometry(0.05, 0.14, 0.3), head, 2.1, 0.74, lz);
    part(new THREE.BoxGeometry(0.05, 0.14, 0.3), tail, -2.1, 0.74, lz);
  });
  part(new THREE.BoxGeometry(0.1, 0.18, 1.7), black, 2.12, 0.4, 0);
  part(new THREE.BoxGeometry(0.1, 0.18, 1.7), black, -2.12, 0.4, 0);
  g.rotation.y = rotY;
  g.position.set(x, 0, z);
  worldGroup.add(g);
}

function addOutdoors(cols, rows) {
  const flat = (w, d, x, z, y, color) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshStandardMaterial({ color, roughness: 1 }));
    m.rotation.x = -Math.PI / 2;
    m.position.set(x, y, z);
    worldGroup.add(m);
  };
  const cx = cols / 2;
  flat(240, 240, cx, rows + 40, -3.15, 0x10150e); // dark ground all around (well below the floor, so it never covers the stairwells)
  flat(160, 9, cx, rows + 4.5, 0.004, 0x1b1b1e); // the road behind you, z 20-29
  flat(160, 2.2, cx, rows + 10.1, 0.004, 0x2e2e2c); // far sidewalk
  flat(1.8, 3.4, FRONT_DOOR.x, rows - 2.4, 0.007, 0x3b3b39); // path from the door to the road
  flat(cols - 2, 1.2, cx, rows - 1.6, 0.006, 0x33332f); // sidewalk along the curb
  for (let i = 0; i < 16; i++) {
    const dash = addBox(1.6, 0.01, 0.12, -14 + i * 3.6, 0.01, rows + 4.5, 0x8a8a7a);
    dash.material.emissive = new THREE.Color(0x15150f);
  }

  // proper streetlights, bright and steady, so the yard, the road and the front of the building can be seen
  brokenLamp = null;
  addStreetLight(2.5, rows - 0.6);
  addStreetLight(10.5, rows - 0.6);
  addStreetLight(18.5, rows - 0.6);
  addStreetLight(6.5, rows + 9.6, -1); // across the road, leaning back over it

  // trees: four in the yard (their trunks block you), more beyond the hedges and across the road
  [[2.5, 15.5, 1.0, false], [4.5, 17.5, 0.9, true], [14.5, 15.5, 1.1, false], [17.5, 17.5, 0.95, false]].forEach((t) =>
    addTree(t[0], t[1], t[2], t[3])
  );
  [[-2.5, 16.5, 1.2, false], [-4.5, 21, 1.0, true], [23.5, 15.5, 1.15, false], [25, 20.5, 0.95, false],
   [3, rows + 10.4, 1.1, false], [10, rows + 10.6, 1.2, true], [17, rows + 10.3, 1.0, false]].forEach((t) =>
    addTree(t[0], t[1], t[2], t[3])
  );

  // parked and stopped cars
  addCar(5.0, rows + 1.5, 0, 0x4a1c1c);
  addCar(15.5, rows + 1.5, 0, 0x20303b);
  addCar(10.5, rows + 6.6, Math.PI, 0x2f2f34);
}

// ---- world building -------------------------------------------------------

// ---- doors -----------------------------------------------------------------

const DOOR_W = 0.88;
const DOOR_H = 2.5;
const DOOR_THICK = 0.07;
const DOOR_TRIM = 0.1;

function makeSignTexture(text, bg, fg) {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 64;
  const t = c.getContext("2d");
  t.fillStyle = bg;
  t.fillRect(0, 0, 256, 64);
  t.strokeStyle = fg;
  t.lineWidth = 3;
  t.strokeRect(5, 5, 246, 54);
  t.fillStyle = fg;
  t.font = 'bold 34px "Courier New", monospace';
  t.textAlign = "center";
  t.textBaseline = "middle";
  t.fillText(text, 128, 34);
  return makeThreeTexture(c);
}

function makePlateTexture(text, bg, fg) {
  const c = document.createElement("canvas");
  c.width = 64;
  c.height = 32;
  const t = c.getContext("2d");
  t.fillStyle = bg;
  t.fillRect(0, 0, 64, 32);
  t.strokeStyle = "rgba(0,0,0,0.5)";
  t.lineWidth = 2;
  t.strokeRect(1, 1, 62, 30);
  t.fillStyle = fg;
  const size = Math.min(22, Math.floor(58 / (text.length * 0.6)));
  t.font = `bold ${size}px "Courier New", monospace`;
  t.textAlign = "center";
  t.textBaseline = "middle";
  t.fillText(text, 32, 17);
  return makeThreeTexture(c);
}

// The door itself, built around its left (hinge) edge. Handles, hinges, plates
// and the rest are real meshes on both faces so it reads as a complete door.
function buildDoorMesh(door) {
  const metal = new THREE.MeshStandardMaterial({ color: door.metal || "#b8963a", roughness: 0.55, metalness: 0.6 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x0a0907, roughness: 1 });
  const side = new THREE.MeshStandardMaterial({ color: door.baseColor, roughness: 0.9 });
  const frontMat = new THREE.MeshStandardMaterial({ map: doorTextures[door.id], roughness: 0.8 });
  const backMat = new THREE.MeshStandardMaterial({ map: doorBackTextures[door.id], roughness: 0.8 });
  const slab = new THREE.Mesh(new THREE.BoxGeometry(DOOR_W, DOOR_H, DOOR_THICK), [side, side, side, side, frontMat, backMat]);
  slab.position.set(DOOR_W / 2, 0, 0);

  const half = DOOR_THICK / 2;
  const yAt = (h) => h - DOOR_H / 2; // height above the floor -> slab-local y
  const hx = DOOR_W / 2 - 0.09; // handle position, near the free edge
  const put = (mesh, x, y, z) => {
    mesh.position.set(x, y, z);
    slab.add(mesh);
    return mesh;
  };
  const box = (w, h, d, m) => new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
  const upright = (r, len, m) => new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 12), m); // axis along Y
  const deep = (r, len, m) => {
    const c = upright(r, len, m);
    c.rotation.x = Math.PI / 2; // axis along Z
    return c;
  };

  [1, -1].forEach((s) => {
    const z0 = s * half;
    if (door.handle === "knob") {
      put(deep(0.034, 0.012, metal), hx, yAt(1.0), z0 + s * 0.006);
      put(deep(0.011, 0.05, metal), hx, yAt(1.0), z0 + s * 0.03);
      put(new THREE.Mesh(new THREE.SphereGeometry(0.032, 12, 10), metal), hx, yAt(1.0), z0 + s * 0.062);
    } else if (door.handle === "lever") {
      put(deep(0.03, 0.01, metal), hx, yAt(1.0), z0 + s * 0.005);
      put(deep(0.01, 0.045, metal), hx, yAt(1.0), z0 + s * 0.027);
      const lever = box(0.13, 0.022, 0.022, metal);
      if (INTERCOMS.some(line => line.room === door.id)) {
        const spindle = put(new THREE.Group(), hx, yAt(1.0), z0 + s * 0.05);
        lever.position.x = -0.045;
        spindle.add(lever);
        (slab.userData.callHandles ||= []).push(spindle);
      } else put(lever, hx - 0.045, yAt(1.0), z0 + s * 0.05);
    } else if (door.handle === "pull") {
      if (s === 1) {
        put(upright(0.014, 0.42, metal), hx, yAt(1.05), z0 + 0.055);
        [-0.17, 0.17].forEach((dy) => put(deep(0.009, 0.055, metal), hx, yAt(1.05) + dy, z0 + 0.027));
      } else {
        put(box(0.1, 0.34, 0.01, metal), hx, yAt(1.05), z0 - 0.005); // push plate on the other side
      }
    } else if (door.handle === "pushbar") {
      const bar = upright(0.014, 0.7, metal);
      bar.rotation.z = Math.PI / 2;
      put(bar, 0, yAt(1.0), z0 + s * 0.05);
      [-0.33, 0.33].forEach((dx) => put(deep(0.012, 0.05, metal), dx, yAt(1.0), z0 + s * 0.025));
    }
    if (door.deadbolt) {
      put(deep(0.03, 0.01, metal), hx, yAt(1.22), z0 + s * 0.005);
      put(deep(0.018, 0.03, metal), hx, yAt(1.22), z0 + s * 0.02);
    }
    if (door.kick) put(box(DOOR_W - 0.1, 0.22, 0.012, metal), 0, yAt(0.15), z0 + s * 0.006);
  });
  // front-face details only
  if (door.keyhole) {
    put(box(0.05, 0.11, 0.008, metal), hx, yAt(0.84), half + 0.004);
    put(box(0.01, 0.034, 0.01, dark), hx, yAt(0.85), half + 0.009);
  }
  if (door.peephole) {
    put(deep(0.016, 0.012, metal), 0, yAt(1.6), half + 0.006);
    put(deep(0.009, 0.014, dark), 0, yAt(1.6), half + 0.008);
  }
  if (door.plate) {
    const plate = new THREE.Mesh(
      new THREE.PlaneGeometry(0.14, 0.07),
      new THREE.MeshStandardMaterial({ map: makePlateTexture(door.plate, "#b89a52", "#2a1f0c"), roughness: 0.4, metalness: 0.5 })
    );
    put(plate, 0, yAt(1.78), half + 0.004);
  }
  [0.25, 1.25, 2.2].forEach((h) => put(upright(0.017, 0.1, metal), -DOOR_W / 2 + 0.003, yAt(h), 0));
  return slab;
}

function addDoorFrame(door) {
  const frame = new THREE.Group();
  frame.position.set(door.x, 0, door.y);
  frame.rotation.y = door.frameYaw || 0;
  const mat = new THREE.MeshStandardMaterial({ color: door.frame || "#222222", roughness: 0.85 });
  const h = DOOR_H + DOOR_TRIM;
  [-0.47, 0.47].forEach((dx) => {
    const jamb = new THREE.Mesh(new THREE.BoxGeometry(0.06, h, 0.18), mat);
    jamb.position.set(dx, h / 2, 0);
    frame.add(jamb);
  });
  const header = new THREE.Mesh(new THREE.BoxGeometry(1.0, DOOR_TRIM, 0.18), mat);
  header.position.set(0, DOOR_H + DOOR_TRIM / 2, 0);
  frame.add(header);
  const sill = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.02, 0.26), new THREE.MeshStandardMaterial({ color: 0x15120f, roughness: 1 }));
  sill.position.set(0, 0.01, 0);
  frame.add(sill);
  worldGroup.add(frame);
}

// Shared, static contact shading for a few fixed furniture footprints only.
// This is a soft floor decal, not an extra light or screen-space AO pass.
let contactShadowResources = null;
function getContactShadowResources() {
  if (contactShadowResources) return contactShadowResources;
  const size = 128, pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const nx = Math.abs((x + 0.5) / size * 2 - 1);
    const ny = Math.abs((y + 0.5) / size * 2 - 1);
    const qx = Math.max(0, nx - 0.66), qy = Math.max(0, ny - 0.66);
    const t = Math.min(1, Math.hypot(qx, qy) / 0.34);
    const value = Math.round(255 * (1 - t * t * (3 - 2 * t)));
    const i = (y * size + x) * 4;
    pixels[i] = pixels[i + 1] = pixels[i + 2] = value;
    pixels[i + 3] = 255;
  }
  const alpha = new THREE.DataTexture(pixels, size, size);
  alpha.name = "furniture-contact-alpha";
  alpha.colorSpace = THREE.NoColorSpace;
  alpha.minFilter = alpha.magFilter = THREE.LinearFilter;
  alpha.generateMipmaps = false;
  alpha.needsUpdate = true;
  const material = (opacity) => new THREE.MeshBasicMaterial({
    color: 0x000000, alphaMap: alpha, opacity, transparent: true,
    depthTest: true, depthWrite: false, fog: true, toneMapped: false,
  });
  contactShadowResources = {
    geometry: new THREE.PlaneGeometry(1, 1),
    materials: { desk: material(0.14), chair: material(0.08), furniture: material(0.10) },
  };
  return contactShadowResources;
}
function addContactShadows() {
  if (levelOf(yawObject.position.x) !== 0) return;
  const resources = getContactShadowResources();
  const group = new THREE.Group();
  group.name = "furniture-contact-shadows";
  const add = (name, x, z, width, depth, kind) => {
    const shadow = new THREE.Mesh(resources.geometry, resources.materials[kind]);
    shadow.name = "contact-shadow:" + name;
    shadow.rotation.x = -Math.PI / 2;
    shadow.scale.set(width, depth, 1);
    shadow.position.set(x, 0.009, z); // just above tile/wood; below existing rugs
    shadow.userData.contactShadow = true;
    shadow.userData.noShadow = true;
    shadow.raycast = function () {}; // never affect beam measurements or picking
    group.add(shadow);
  };
  // Bounds stay inside the lobby floor (z >= 10), away from the hall door.
  add("reception-desk", 3.0, 10.87, 0.90, 1.72, "desk");
  add("reception-chair", 2.15, 11.0, 0.66, 0.66, "chair");
  const apt = APT_DEFS.find((a) => a.id === "apt2");
  if (apt) {
    add("apt2-bed", apt.ox + 0.55, 1.5, 1.08, 2.04, "furniture");
    add("apt2-nightstand", apt.ox + 1.25, 0.35, 0.60, 0.60, "furniture");
    add("apt2-dresser", apt.ox + 1.95, 0.30, 0.90, 0.54, "furniture");
  }
  // A group keeps shared geometry/materials alive through disposeWorld().
  worldGroup.add(group);
}

function disposeWorld() {
  worldGroup.children.slice().forEach((obj) => {
    worldGroup.remove(obj);
    if (obj.geometry) obj.geometry.dispose();
    if (obj.material && obj.userData.disposeMaterial) {
      if (obj.material.map) obj.material.map.dispose();
      obj.material.dispose();
    }
  });
}

const victimModels = new Map();
let bloodSpillTexture;
let storageSet = null;

function inStorageRoom(x, z) {
  return x >= 1 && x < 4 && z >= 1 && z < 4;
}

function makeBloodSpill() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const paint = canvas.getContext("2d");
  let seed = 101;
  const random = () => ((seed = seed * 48271 % 2147483647) / 2147483647);
  for (let i = 0; i < 56; i++) {
    const clump = i < 28;
    paint.fillStyle = clump ? "#471010" : "#761518";
    paint.globalAlpha = clump ? 0.72 : 0.55;
    paint.beginPath();
    paint.ellipse(64 + (random() - 0.5) * (clump ? 64 : 112), 58 + (random() - 0.5) * (clump ? 50 : 102),
      (clump ? 8 : 1) + random() * (clump ? 16 : 3), (clump ? 7 : 1) + random() * (clump ? 14 : 4),
      random() * Math.PI, 0, Math.PI * 2);
    paint.fill();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeVictim(victim) {
  const model = new THREE.Group();
  model.name = victim.id;
  model.position.set(victim.x, 0, victim.y);
  model.rotation.y = victim.yaw;
  const material = (color, roughness = 0.8) => new THREE.MeshStandardMaterial({ color, roughness });
  const skin = material(0x9c8273), shirt = material(victim.coat), trousers = material(0x292b2b);
  const boots = material(0x1c1b1a), blood = material(0x641719, 0.34), tissue = material(0x8a3237, 0.38);
  const ball = new THREE.SphereGeometry(1, 12, 8);
  const part = (mat, x, y, z, w, h, d, tilt = 0) => {
    const mesh = new THREE.Mesh(ball, mat);
    mesh.position.set(x, y, z);
    mesh.scale.set(w, h, d);
    mesh.rotation.y = tilt;
    model.add(mesh);
    return mesh;
  };
  bloodSpillTexture ||= makeBloodSpill();
  const stain = new THREE.Mesh(new THREE.PlaneGeometry(1.75, 2.3), new THREE.MeshStandardMaterial({
    map: bloodSpillTexture, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2,
  }));
  stain.rotation.x = -Math.PI / 2;
  stain.position.set(0.03, 0.019, 0.08);
  stain.userData.noShadow = true;
  model.add(stain);
  part(shirt, 0, 0.145, -0.17, 0.245, 0.145, 0.32);
  part(trousers, 0, 0.105, 0.27, 0.19, 0.105, 0.22);
  part(skin, -0.045, 0.115, -0.64, 0.115, 0.105, 0.146, 0.32);
  part(boots, -0.06, 0.10, -0.72, 0.116, 0.102, 0.083);
  part(blood, 0.045, 0.15, -0.54, 0.074, 0.064, 0.073);
  for (const side of [-1, 1]) {
    part(shirt, side * 0.29, 0.101, -0.20, 0.078, 0.077, 0.24, side * 0.39);
    part(skin, side * 0.45, 0.062, -0.01, 0.063, 0.036, 0.102, side * 0.65);
    part(trousers, side * 0.121, 0.099, 0.58, 0.092, 0.09, 0.35, side * 0.11);
    part(boots, side * 0.157, 0.061, 0.92, 0.081, 0.065, 0.155, side * 0.23);
    part(boots, -0.045 + side * 0.038, 0.207, -0.622, 0.026, 0.006, 0.009, 0.32);
  }
  if (victim.exposed) {
    part(blood, 0.021, 0.135, 0.085, 0.186, 0.105, 0.23, -0.2);
    part(tissue, 0.12, 0.186, 0.15, 0.067, 0.051, 0.098);
    part(tissue, -0.08, 0.172, 0.06, 0.076, 0.05, 0.066);
    const curves = [
      [[-0.12, 0.21, 0.00], [0.01, 0.23, 0.02], [0.11, 0.187, 0.12], [-0.04, 0.19, 0.23], [-0.21, 0.07, 0.18], [-0.27, 0.041, 0.31]],
      [[0.06, 0.21, 0.05], [0.00, 0.18, 0.13], [0.15, 0.16, 0.20], [0.25, 0.065, 0.15], [0.24, 0.034, 0.27]],
    ];
    for (const points of curves) {
      const path = new THREE.CatmullRomCurve3(points.map(([x, y, z]) => new THREE.Vector3(x, y, z)));
      model.add(new THREE.Mesh(new THREE.TubeGeometry(path, 16, 0.028, 7, false), tissue));
    }
  }
  return model;
}

function addCrimeScenes() {
  const p = yawObject.position, level = levelOf(p.x), storage = inStorageRoom(p.x, p.z);
  storageSet = null;
  for (const victim of VICTIMS) {
    if (levelOf(victim.x) !== level) continue;
    if (victim.id === "storageVictim" && !storage) continue;
    if (!victimModels.has(victim.id)) victimModels.set(victim.id, makeVictim(victim));
    worldGroup.add(victimModels.get(victim.id));
  }
  if (!storage) return;

  const hinge = new THREE.Group();
  hinge.position.set(CAPTIVITY.exit.x - 0.45, 0, 3.94);
  const door = addBox(0.9, 2.11, 0.075, 0.45, 1.10, 0, 0x353d38);
  const handle = addBox(0.14, 0.06, 0.08, 0.7, 0.97, -0.048, 0x909087);
  hinge.add(door, handle);
  worldGroup.add(hinge);
  const doorLight = new THREE.PointLight(0xe7a453, 1.9, 2.7, 2);
  doorLight.position.set(CAPTIVITY.exit.x, 0.10, 3.77);
  worldGroup.add(doorLight);

  const alarm = CAPTIVITY.alarm;
  addBox(0.48, 0.10, 0.61, alarm.x + 0.08, 0.78, alarm.y, 0x413a33);
  addBox(0.07, 0.72, 0.07, alarm.x + 0.25, 0.37, alarm.y - 0.24, 0x48413a);
  const casing = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 0.095, 20),
    new THREE.MeshStandardMaterial({ color: 0x705041, roughness: 0.68 }));
  casing.rotation.z = Math.PI / 2;
  casing.position.set(alarm.x, 0.94, alarm.y);
  worldGroup.add(casing);
  const dial = new THREE.Mesh(new THREE.CircleGeometry(0.088, 18),
    new THREE.MeshBasicMaterial({ color: 0xc6a77a }));
  dial.rotation.y = -Math.PI / 2;
  dial.position.set(alarm.x - 0.05, 0.94, alarm.y);
  worldGroup.add(dial);
  addBox(0.017, 0.082, 0.016, alarm.x - 0.054, 0.962, alarm.y, 0x352a21);

  addBox(0.41, 0.08, 0.4, 2.25, 0.45, 2.87, 0x50362a);
  addBox(0.4, 0.65, 0.08, 2.25, 0.76, 3.06, 0x50362a);
  for (const x of [2.1, 2.4]) for (const z of [2.72, 3.01]) addBox(0.06, 0.45, 0.06, x, 0.225, z, 0x32271e);
  const light = new THREE.PointLight(0xc18a57, 9, 5, 2);
  light.position.set(2.43, 2.25, 2.2);
  worldGroup.add(light);
  storageSet = { hinge, doorLight, light, dial };
}

function buildWorld() {
  clearFurnitureViews();
  disposeWorld();
  finaleSet = null;
  upstairsTvScreen = null;
  doorPivots = {};
  entityBlock = [];
  elevPanels = [];
  elevLight = null;
  elevLightMat = null;
  staffSignMat = null;
  staffHaloMat = null;
  staffSignLight = null;
  solids = [];
  deskLamp = null;
  flickerLights = [];
  swayers = [];
  flies = [];
  openAnims = [];
  aptPillow = {};
  aptDoors = {};
  doorAnims = [];
  lootMeshes = {};
  clearScares();

  const rows = MAP.length;
  const cols = MAP[0].length;
  const interiorMat = new THREE.MeshStandardMaterial({ map: interiorWallTexture, roughness: 0.95 });
  // No moon: the street walls and roof carry a faint cold glow of their own.
  const facadeMat = new THREE.MeshStandardMaterial({ map: facadeTexture, roughness: 0.95, emissive: 0x03050a });
  const lobbyWallMat = getWallMats().lobby; // the lobby side of the front wall matches the rest of the lobby
  const facadeGeo = new THREE.BoxGeometry(1, FACADE_H, 1);
  const wallGeo = new THREE.BoxGeometry(1, WALL_HEIGHT, 1);

  const doorCol = Math.floor(FRONT_DOOR.x);
  const doorRow = Math.floor(FRONT_DOOR.y);

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      if (MAP[row][col] !== 1) continue;
      if (col > 21 && row > 12) continue;
      if (col === Math.floor(ELEVATOR.x) && row === Math.floor(ELEVATOR.y - 0.5)) continue; // the elevator cab takes this wall block
      if (doorAtCell(col, row)) continue; // door cells are drawn separately below
      const street = row >= doorRow;
      // the facade row shows the street texture outside and plain lobby wall inside
      const faces = row === doorRow ? [facadeMat, facadeMat, facadeMat, facadeMat, facadeMat, lobbyWallMat] : facadeMat;
      const mesh = new THREE.Mesh(street ? facadeGeo : wallGeo, street ? faces : wallMatsFor(col, row));
      mesh.position.set(col + 0.5, (street ? FACADE_H : WALL_HEIGHT) / 2, row + 0.5);
      worldGroup.add(mesh);
    }
  }

  for (let col = 0; col < 21; col++) {
    if (MAP[0][col] !== 0) continue; // studios open onto row 0: draw their north wall just outside the map
    const w = new THREE.Mesh(wallGeo, wallMatsFor(col, -1));
    w.position.set(col + 0.5, WALL_HEIGHT / 2, -0.5);
    worldGroup.add(w);
  }

  // Hedges along the left/right edge of the yard, curb along the road.
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      if (MAP[row][col] !== 2) continue;
      if (row === rows - 1) {
        addBox(1, 0.22, 1, col + 0.5, 0.11, row + 0.5, 0x4d4d4a);
      } else {
        addBox(1, 1.1, 1, col + 0.5, 0.55, row + 0.5, 0x182b1b);
        addBox(0.88, 0.22, 0.88, col + 0.5, 1.2, row + 0.5, 0x1d3522);
      }
    }
  }

  // Floor and ceiling are cut where stairs go down (floor) or up through (ceiling).
  const interiorRows = doorRow + 1;
  const holeRect = (s) => ({ x0: s.x0, x1: s.x1, z0: Math.min(s.z0, s.z1), z1: Math.max(s.z0, s.z1) });
  const floorHoles = STAIRS.filter((s) => s.rise < 0).map(holeRect);
  const ceilHoles = STAIRS.filter((s) => s.rise > 0).map(holeRect);
  addPlaneWithHoles(0, -Math.PI / 2, new THREE.MeshStandardMaterial({ color: 0x3a3228, roughness: 1 }), cols, interiorRows, floorHoles);

  const streetRows = rows - doorRow;
  const streetFloor = new THREE.Mesh(
    new THREE.PlaneGeometry(cols, streetRows),
    new THREE.MeshStandardMaterial({ color: 0x232c1f, roughness: 1 })
  );
  streetFloor.rotation.x = -Math.PI / 2;
  streetFloor.position.set(cols / 2, 0, doorRow + streetRows / 2);
  worldGroup.add(streetFloor);

  const ceilMat = new THREE.MeshStandardMaterial({ color: 0x16161e, roughness: 1, side: THREE.DoubleSide }); // solid from below, so no sky shows through
  addPlaneWithHoles(WALL_HEIGHT, Math.PI / 2, ceilMat, cols, interiorRows, ceilHoles);

  // Roof: a cornice that overhangs the facade, and a pitched slope behind it.
  const roofMat = new THREE.MeshStandardMaterial({ color: 0x1a1512, roughness: 1, side: THREE.DoubleSide, emissive: 0x020309 });
  const cornice = new THREE.Mesh(new THREE.BoxGeometry(cols, 0.35, 1.6), roofMat);
  cornice.position.set(cols / 2, FACADE_H + 0.17, doorRow + 0.6);
  worldGroup.add(cornice);
  const tilt = 0.35;
  const eaveZ = doorRow + 0.6;
  const ridgeZ = 3;
  const run = eaveZ - ridgeZ;
  const slope = new THREE.Mesh(new THREE.PlaneGeometry(cols, run / Math.cos(tilt)), roofMat);
  slope.rotation.x = tilt - Math.PI / 2;
  slope.position.set(cols / 2, FACADE_H + 0.35 + (run * Math.tan(tilt)) / 2, (eaveZ + ridgeZ) / 2);
  worldGroup.add(slope);
  const chimney = new THREE.Mesh(new THREE.BoxGeometry(0.9, 2.2, 0.9), roofMat);
  chimney.position.set(13.5, FACADE_H + 1.6, 8.5);
  worldGroup.add(chimney);

  // Every door is a full hinged door: slab, frame, handles, hinges.
  doorList().forEach((door) => {
    const pivot = new THREE.Group();
    const frameYaw = door.frameYaw || 0;
    pivot.position.set(door.x - Math.cos(frameYaw) * DOOR_W / 2, DOOR_H / 2, door.y + Math.sin(frameYaw) * DOOR_W / 2);
    const swing = isDoorOpen(door) ? (door.openAngle ?? DOOR_OPEN_ANGLE) : 0;
    pivot.rotation.y = frameYaw + swing;
    pivot.add(buildDoorMesh(door));
    worldGroup.add(pivot);
    doorPivots[door.id] = pivot;
    addDoorFrame(door);
  });

  // Fill the wall above each door frame.
  doorList().forEach((door) => {
    const top = door.isFront ? FACADE_H : WALL_HEIGHT;
    const low = DOOR_H + DOOR_TRIM;
    const lintel = new THREE.Mesh(
      new THREE.BoxGeometry(1, top - low, 1),
      door.isFront ? facadeMat : interiorMat
    );
    lintel.position.set(Math.floor(door.x) + 0.5, low + (top - low) / 2, Math.floor(door.y) + 0.5);
    worldGroup.add(lintel);
  });

  // ---- the entrance: stone surround, canopy on two columns, lit sign, lantern ----
  const fx = FRONT_DOOR.x;
  const faceZ = doorRow + 1; // street face of the facade
  const stone = 0x3a3d39;
  addBox(0.2, 3.2, 0.12, fx - 0.65, 1.6, faceZ + 0.06, stone); // pilasters
  addBox(0.2, 3.2, 0.12, fx + 0.65, 1.6, faceZ + 0.06, stone);
  addBox(1.7, 0.24, 0.16, fx, 2.78, faceZ + 0.08, stone); // header slab over the door
  const address = new THREE.Mesh(
    new THREE.PlaneGeometry(0.62, 0.19),
    new THREE.MeshStandardMaterial({ map: makePlateTexture(FRONT_DOOR.plateNumber, "#b89a52", "#2a1f0c"), roughness: 0.4, metalness: 0.5 })
  );
  address.position.set(fx, 2.78, faceZ + 0.165);
  worldGroup.add(address);
  addBox(3.6, 0.16, 2.2, fx, 3.15, faceZ + 1.1, 0x2a2c2b); // canopy
  addBox(3.7, 0.08, 0.1, fx, 3.0, faceZ + 2.15, 0x1c1d1c);
  [fx - 1, fx + 1].forEach((cx) => addBox(0.24, 3.1, 0.24, cx, 1.55, faceZ + 1.5, stone));
  const apron = new THREE.Mesh(
    new THREE.PlaneGeometry(3.4, 2.4),
    new THREE.MeshStandardMaterial({ color: 0x353533, roughness: 1 })
  );
  apron.rotation.x = -Math.PI / 2;
  apron.position.set(fx, 0.008, faceZ + 1.2);
  worldGroup.add(apron);
  const doormat = new THREE.Mesh(
    new THREE.PlaneGeometry(1.2, 0.7),
    new THREE.MeshStandardMaterial({ color: 0x3a1717, roughness: 1 })
  );
  doormat.rotation.x = -Math.PI / 2;
  doormat.position.set(fx, 0.016, faceZ + 0.5);
  worldGroup.add(doormat);
  const sign = new THREE.Mesh(
    new THREE.PlaneGeometry(1.9, 0.48),
    new THREE.MeshBasicMaterial({ map: makeSignTexture(FRONT_DOOR.signText, "#14200f", "#c3e182") })
  );
  sign.position.set(fx, 3.75, faceZ + 0.02);
  worldGroup.add(sign);
  addBox(0.02, 0.3, 0.02, fx, 2.95, faceZ + 1.0, 0x1a1a18); // hanging lantern
  const lanternGlass = new THREE.Mesh(
    new THREE.BoxGeometry(0.16, 0.2, 0.16),
    new THREE.MeshBasicMaterial({ color: 0xd4e68c })
  );
  lanternGlass.position.set(fx, 2.7, faceZ + 1.0);
  worldGroup.add(lanternGlass);
  const doorGlow = new THREE.PointLight(0xc3e182, 1.8, 8, 2);
  doorGlow.position.set(fx, 2.6, faceZ + 1.0);
  worldGroup.add(doorGlow);
  const signGlow = new THREE.PointLight(0xc3e182, 0.8, 6, 2);
  signGlow.position.set(fx, 3.6, faceZ + 0.8);
  worldGroup.add(signGlow);

  // The only other light outside: one street lamp, off to the side.
  addOutdoors(cols, rows);

  // The first thing you see on the left, just past the door.
  addReceptionDesk(3.0, 10.8);
  addLobbyExtras();
  if (yawObject.position.x < 21) {
    addWallDecor();
    addGroundServiceRoute();
  }
  addPlant(18.6, 8.7);
  addPlant(14.7, 8.7);
  addPlant(19.3, 12.3);
  addRunner(10.5, 5.5, 17, 1.1);
  addStairs();
  FIXTURES.forEach(addFixture);
  // the hallway has no light of its own: only your flashlight

  addLevels();
  {
    if (yawObject.position.x < 21) APT_DEFS.forEach(addApartment);
  }
  if (levelOf(yawObject.position.x) === 2) addBasementDecor();
  addCrimeScenes();
  addFluorescents();
  addInkDecor();
  addActivities();
  addScareProps();
  addTV();
  addOptionalSupplyCache();
  worldGroup.traverse((o) => { if (o.isPointLight) o.intensity *= 1.1; }); // environment 10% brighter
  NPCS.forEach((npc) => addMarkerSprite(npc.x, npc.y, npc.color, 0.9));
  ITEMS.filter((it) => !state.inventory[it.id] && !it.hidden).forEach((it) => {
    if (it.id === "flashlight") addFlashlightModel(it.x, 0.78, it.y);
    else if (it.id === "johnKey") addKeyModel(it.x, 0.775, it.y);
    else if (it.id === "apt2Key" || it.id === "elevKey") addKeyModel(it.x, it.h + 0.005, it.y);
    else if (it.id === "axe") addAxeModel(it.x, 0.07, it.y);
    else if (/^handle\d$/.test(it.id)) {
      const hb = addBox(0.3, 0.035, 0.035, it.x, 0.03, it.y, 0x6a6a70); hb.rotation.y = it.x * 3.1;
      const hk = addBox(0.09, 0.07, 0.07, it.x, 0.04, it.y, 0x8a8a92); hk.rotation.y = it.x * 3.1;
    }
    else if (it.name === "Batteries") addBatteryModel(it.x, it.h || 0, it.y);
    else if (it.id === "hallCoin") { // an old worn coin lying on the floor
      const gold = new THREE.MeshStandardMaterial({ color: 0xb88a32, roughness: 0.38, metalness: 0.85 });
      const dull = new THREE.MeshStandardMaterial({ color: 0x7a5a1e, roughness: 0.6, metalness: 0.7 });
      const c = new THREE.Group(); c.position.set(it.x, it.h - 0.012, it.y); c.rotation.set(0.06, 0.7, 0.05);
      c.add(new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.036, 0.005, 20), gold));
      const rim = new THREE.Mesh(new THREE.TorusGeometry(0.031, 0.0035, 6, 20), dull); rim.rotation.x = Math.PI / 2; rim.position.y = 0.0025; c.add(rim);
      const face = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, 0.002, 12), dull); face.position.y = 0.0035; c.add(face);
      for (let k = 0; k < 8; k++) { const dot = new THREE.Mesh(new THREE.BoxGeometry(0.004, 0.0015, 0.004), dull); const an = k * Math.PI / 4; dot.position.set(Math.cos(an) * 0.024, 0.003, Math.sin(an) * 0.024); c.add(dot); }
      worldGroup.add(c);
    }
    else if (it.can) {
      const tin = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.1, 10), new THREE.MeshStandardMaterial({ color: 0x8e8c84, roughness: 0.45, metalness: 0.7 }));
      tin.position.set(it.x, it.h + 0.05, it.y); tin.rotation.z = 0.15; worldGroup.add(tin);
      const band = new THREE.Mesh(new THREE.CylinderGeometry(0.0365, 0.0365, 0.045, 10), new THREE.MeshStandardMaterial({ color: 0x8a3a2a, roughness: 0.8 })); band.position.copy(tin.position); band.rotation.z = 0.15; worldGroup.add(band);
    }
    else if (it.journal) {
      const nb = addBox(0.15, 0.022, 0.21, it.x, it.h + 0.012, it.y, 0x2a1a14); nb.rotation.y = 0.35;
      const pg = addBox(0.135, 0.014, 0.195, it.x, it.h + 0.016, it.y, 0xd8d2bc); pg.rotation.y = 0.35;
      const bd = addBox(0.02, 0.026, 0.21, it.x - 0.062 * Math.cos(0.35), it.h + 0.013, it.y + 0.062 * Math.sin(0.35), 0x5a1a14); bd.rotation.y = 0.35;
    }
    else if (it.tape) {
      addBox(0.19, 0.03, 0.1, it.x, (it.h || 0.02) + 0.015, it.y, 0x151515);
      addBox(0.08, 0.005, 0.06, it.x, (it.h || 0.02) + 0.032, it.y, 0xd8d2bc);
      addBox(0.03, 0.006, 0.02, it.x - 0.05, (it.h || 0.02) + 0.036, it.y, 0x8a1c14);
    }
    else if (it.note) {
      const paper = new THREE.Mesh(
        new THREE.PlaneGeometry(0.22, 0.28),
        new THREE.MeshStandardMaterial({ map: new THREE.CanvasTexture(drawPaper(document.createElement("canvas"), it.paper, it.sloppy, it.seed)), roughness: 1, transparent: true, alphaTest: 0.4 })
      );
      paper.rotation.set(-Math.PI / 2, 0, it.seed * 0.7);
      paper.position.set(it.x, (it.h || 0.02) + 0.005, it.y);
      worldGroup.add(paper);
    }
    else addMarkerSprite(it.x, it.y, it.color, 0.4, it.height);
  });
  addContactShadows();
  restoreFurnitureContents();
  worldGroup.traverse((o) => {
    if (o.isMesh && !o.userData.noShadow) {
      o.castShadow = true;
      o.receiveShadow = true;
    }
  });
}

// Ceiling fluorescent tubes on the ground floor, switched on by the breaker.
let fluoLights = [];
let fluoTimer = 0;
var fluoTubeMat = null;
const FLUORESCENTS = [
  [3.5, 11.5], [8.0, 11.5], // the lobby is the only lit room on the ground floor; the hallway and flats stay dark
];
let f2Tubes = [];
let f2Timer = 0;
function addF2Tubes() {
  f2Tubes = [];
  if (!state.flags.powerOn || levelOf(yawObject.position.x) !== 1) return;
  [25.5, 31, 36.5, 42].forEach((x) => {
    addBox(1.3, 0.05, 0.22, x, WALL_HEIGHT - 0.03, 6.5, 0x9a9a96);
    const out = !!state.flags.f2Out;
    const mat = new THREE.MeshBasicMaterial({ color: out ? 0x1c1d1c : 0xeaf6e0 });
    const tube = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.03, 0.12), mat);
    tube.position.set(x, WALL_HEIGHT - 0.07, 6.5);
    worldGroup.add(tube);
    if (out) return;
    const l = new THREE.PointLight(0xe4f2dc, 9, 12, 2);
    l.position.set(x, WALL_HEIGHT - 0.2, 6.5);
    worldGroup.add(l);
    f2Tubes.push({ l, mat, base: 9 * 1.1 });
  });
}
function updateF2Lights(dt) {
  if (!f2Tubes.length || state.phase !== "explore" || state.transition) return;
  f2Timer += dt;
  const T0 = 2.2, T1 = T0 + 3.4; // steady at first, then a stuttering death
  let k = 1;
  if (f2Timer > T0) {
    const u = f2Timer - T0;
    k = Math.sin(u * 41) * Math.sin(u * 13.7) > 0.1 - u * 0.12 ? 0.05 + Math.random() * 0.2 : 1 - u / 3.4 * 0.5;
  }
  if (f2Timer > T1) {
    state.flags.f2Out = true;
    playBang();
    scareBlackout = 0.35;
    doorShake = 0.25;
    f2Tubes.forEach((t) => { t.l.parent && t.l.parent.remove(t.l); t.mat.color.set(0x1c1d1c); });
    f2Tubes = [];
    return;
  }
  f2Tubes.forEach((t, i) => {
    const kk = i % 2 ? Math.min(1, k * 1.3) : k;
    t.l.intensity = t.base * kk;
    t.mat.color.setRGB(0.92 * kk + 0.05, 0.96 * kk + 0.05, 0.88 * kk + 0.05);
  });
}
function addFluorescents() {
  fluoLights = [];
  f2Timer = 0;
  addF2Tubes();
  const px = yawObject.position.x;
  if (px >= 21) return;
  // the lobby tubes are always on; the only flat tube is apartment 2's, and only once its wall switch is flipped
  const spots = (state.flags.lobbyDead ? [] : FLUORESCENTS).map(([x, z]) => [x, z, 20, 14]).concat(state.flags.powerOn ? [[APT_DEFS.find((a) => a.id === "apt2").ox + 1.5, 2.0, 9, 5]] : []);
  const tubeMat = new THREE.MeshBasicMaterial({ color: 0xeaf6e0 });
  fluoTubeMat = tubeMat;
  spots.forEach(([x, z, power, reach]) => {
    addBox(1.3, 0.05, 0.22, x, WALL_HEIGHT - 0.03, z, 0x9a9a96); // housing
    const tube = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.03, 0.12), tubeMat);
    tube.position.set(x, WALL_HEIGHT - 0.07, z);
    worldGroup.add(tube);
    const l = new THREE.PointLight(0xe4f2dc, power, reach, 2);
    l.position.set(x, WALL_HEIGHT - 0.2, z);
    worldGroup.add(l);
    l.userData.base = power;
    fluoLights.push(l);
  });
}
function updateFluorescents(dt) {
  if (!fluoLights.length) return;
  fluoTimer -= dt;
  if (fluoTimer > 0) return;
  fluoTimer = 0.06 + Math.random() * 0.12;
  fluoLights.forEach((l) => (l.intensity = l.userData.base * 1.1));
  if (Math.random() < 0.05) {
    const l = fluoLights[Math.floor(Math.random() * fluoLights.length)];
    l.intensity = l.userData.base * 1.1 * (0.15 + Math.random() * 0.4); // a tube stutters
  }
}

function addAxeModel(x, y, z) {
  const g = buildAxeGroup();
  g.position.set(x, y, z);
  g.rotation.y = 0.5;
  worldGroup.add(g);
}


// ---- the apartments --------------------------------------------------------------------
let tileTex = null;
function getTileTexture() {
  if (tileTex) return tileTex;
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const x = c.getContext("2d");
  x.fillStyle = "#5a574d";
  x.fillRect(0, 0, 64, 64);
  x.fillStyle = "#48453c";
  x.fillRect(0, 0, 32, 32);
  x.fillRect(32, 32, 32, 32);
  x.strokeStyle = "#25231f";
  x.lineWidth = 3;
  x.strokeRect(0, 0, 64, 64);
  x.beginPath();
  x.moveTo(32, 0); x.lineTo(32, 64); x.moveTo(0, 32); x.lineTo(64, 32);
  x.stroke();
  tileTex = new THREE.CanvasTexture(c);
  tileTex.wrapS = tileTex.wrapT = THREE.RepeatWrapping;
  return tileTex;
}
function flatTiles(x0, z0, w, d) {
  const t = getTileTexture().clone();
  t.repeat.set(w / 0.7, d / 0.7);
  t.needsUpdate = true;
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshStandardMaterial({ map: t, roughness: 0.9 }));
  m.rotation.x = -Math.PI / 2;
  m.position.set(x0 + w / 2, 0.006, z0 + d / 2);
  worldGroup.add(m);
}

function addApartment(a) {
  const ox = a.ox;
  const dmg = APT_DAMAGE[a.id];
  let seed = (ox * 7919) % 2147483647 || 17;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  // furniture group: local origin = centre on the floor, faces +z (south) at rot 0
  const furn = (rx, rz, rot, solid, build) => {
    const G = new THREE.Group();
    G.position.set(ox + rx, 0, rz);
    G.rotation.y = rot || 0;
    worldGroup.add(G);
    buildTarget = G;
    build((w, h, d, x, y, z, c) => addBox(w, h, d, x, y, z, c));
    buildTarget = null;
    if (solid) addSolid(ox + rx, rz, solid[0], solid[1]);
    return G;
  };
  const wood = 0x4a3524, darkwood = 0x2f2218, white = 0xb4b0a2, grime = 0x2c2a26;
  const W = -Math.PI / 2; // faces west (the kitchen wall faces into the room)

  flatTiles(ox + 2.3, 0.75, 0.7, 2.1); // kitchenette floor

  // ---- kitchenette along the east wall: counter + sink, stove, fridge, cabinets above
  furn(2.7, 1.2, W, [0.6, 0.9], (b) => {
    b(0.45, 0.85, 0.6, 0.225, 0.43, 0, wood); // solid half
    b(0.45, 0.85, 0.03, -0.225, 0.43, -0.285, wood); // the cupboard: back, end, floor, shelf, cans
    b(0.03, 0.85, 0.6, -0.435, 0.43, 0, wood);
    b(0.45, 0.03, 0.6, -0.225, 0.03, 0, darkwood);
    b(0.42, 0.02, 0.55, -0.225, 0.45, 0, darkwood);
    b(0.07, 0.1, 0.07, -0.3, 0.51, -0.1, 0x7a3a2a);
    b(0.07, 0.1, 0.07, -0.2, 0.51, -0.18, 0x8a8a70);
    b(0.07, 0.1, 0.07, -0.12, 0.51, -0.08, 0x4a6a3a);
    b(0.07, 0.1, 0.07, -0.3, 0.14, -0.1, 0x6a5a20);
    b(0.94, 0.05, 0.64, 0, 0.88, 0, 0x2a2926);
    b(0.4, 0.03, 0.36, 0.22, 0.9, 0.02, 0x15150f); // sink
    b(0.04, 0.2, 0.04, 0.22, 1.0, -0.2, 0x8a8a86);
    const pv = new THREE.Group();
    pv.position.set(-0.45, 0.43, 0.3);
    buildTarget.add(pv);
    aptDoors[a.id + "_under"] = pv;
    pv.rotation.y = ((state.flags.doorsOpenA || {})[a.id + "_under"]) ? DOOR_OPEN : 0;
    if (a.id === "apt2") {
      const lt = new THREE.PointLight(0xffe2b0, 0, 2.2, 2);
      lt.userData.on = 1.2;
      lt.intensity = pv.rotation.y ? 1.2 : 0;
      lt.position.set(-0.2, 0.55, 0.1);
      buildTarget.add(lt);
      aptDoors[a.id + "_under_light"] = lt;
    }
    const prev = buildTarget;
    buildTarget = pv;
    addBox(0.43, 0.8, 0.03, 0.215, 0, 0.015, 0x4a3524);
    addBox(0.025, 0.14, 0.03, 0.38, 0, 0.045, 0x8a8a76);
    buildTarget = prev;
  });

  // ---- bed, nightstand, dresser
  furn(0.55, 1.5, 0, [0.9, 1.8], (b) => {
    [[-0.38, -0.8], [0.38, -0.8], [-0.38, 0.8], [0.38, 0.8]].forEach(([x, z]) => b(0.05, 0.28, 0.05, x, 0.14, z, darkwood));
    b(0.9, 0.06, 1.8, 0, 0.3, 0, darkwood);
    b(0.82, 0.14, 1.7, 0, 0.41, 0, 0x6a665a); // stained mattress
    b(0.82, 0.05, 0.95, 0, 0.5, 0.35, 0x4a2a2a);
    b(0.92, 0.65, 0.05, 0, 0.6, -0.88, darkwood);
  });
  {
    const pm = addBox(0.42, 0.1, 0.32, ox + 0.55, 0.53, 0.88, 0x8a8678);
    pm.rotation.y = 0.06;
    aptPillow[a.id] = { m: pm, bx: ox + 0.55, by: 0.53, bz: 0.88 };
  }
  furn(1.25, 0.35, 0, [0.4, 0.4], (b) => {
    b(0.4, 0.5, 0.4, 0, 0.25, 0, wood);
    b(0.3, 0.12, 0.02, 0, 0.34, 0.21, darkwood);
  });
  furn(1.95, 0.3, 0, [0.7, 0.4], (b) => {
    b(0.7, 0.88, 0.4, 0, 0.44, 0, wood);
    [0.22, 0.5, 0.76].forEach((y) => { b(0.62, 0.012, 0.02, 0, y, 0.21, darkwood); b(0.05, 0.03, 0.03, 0, y - 0.09, 0.22, 0x8a8a76); });
  });

  // ---- couch (west wall, south end) and a small desk (south-east corner)
  if (a.id !== "apt2") furn(2.45, 3.6, W, [0.5, 0.7], (b) => {
    b(0.7, 0.05, 0.5, 0, 0.74, 0, wood);
    b(0.04, 0.72, 0.46, -0.31, 0.36, 0, darkwood);
    b(0.04, 0.72, 0.46, 0.31, 0.36, 0, darkwood);
    b(0.3, 0.35, 0.4, 0.15, 0.5, 0, darkwood); // drawers
  });
  addBox(0.9, 0.012, 1.0, ox + 1.4, 0.009, 2.5, 0x3b2323); // worn rug
  if (a.id === "apt2") {
    // lived-in clutter: window with broken blinds and torn curtains, lamp, laundry, takeout, trash
    // the window on the back (north) wall: moonlight and a curtain drawn part-way
    const wx = ox + 1.5;
    const paneMat = new THREE.MeshBasicMaterial({ color: 0x3a5486, fog: false });
    const pane = new THREE.Mesh(new THREE.BoxGeometry(0.95, 1.0, 0.01), paneMat);
    pane.position.set(wx, 1.65, 0.03);
    worldGroup.add(pane);
    const moon = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.13, 0.01), new THREE.MeshBasicMaterial({ color: 0xeaf0ff, fog: false }));
    moon.position.set(wx + 0.28, 1.98, 0.04);
    worldGroup.add(moon);
    addBox(1.05, 0.05, 0.05, wx, 2.17, 0.05, 0x3a2c20);
    addBox(1.05, 0.05, 0.06, wx, 1.13, 0.06, 0x3a2c20);
    addBox(0.05, 1.05, 0.05, wx - 0.5, 1.65, 0.05, 0x3a2c20);
    addBox(0.05, 1.05, 0.05, wx + 0.5, 1.65, 0.05, 0x3a2c20);
    addBox(0.03, 1.0, 0.03, wx, 1.65, 0.06, 0x3a2c20);
    addBox(0.95, 0.03, 0.03, wx, 1.65, 0.06, 0x3a2c20);
    addBox(1.5, 0.025, 0.025, wx, 2.3, 0.14, 0x2a2018); // curtain rod
    [[-0.5, 0.0], [-0.4, 0.03], [-0.31, 0.0], [0.5, 0.0], [0.41, 0.03], [0.33, 0.0]].forEach(([dx, dz], i) => {
      const cur = addBox(0.1, 1.15 - (i === 4 ? 0.2 : 0), 0.04, wx + dx, 1.72 - (i === 4 ? 0.1 : 0), 0.12 + dz, i % 2 ? 0x3f313c : 0x4a3a46);
      cur.rotation.z = (i === 1 ? 0.03 : 0);
    });
    // moonlight: a cool light from the window and a pale lattice of it on the floor
    const moonL = new THREE.PointLight(0x8aa4e0, 1.5, 5.5, 2);
    moonL.position.set(wx, 1.7, 0.5);
    worldGroup.add(moonL);
    const patchMat = new THREE.MeshBasicMaterial({ color: 0x9ab4ea, transparent: true, opacity: 0.2, depthWrite: false, fog: false });
    [[-0.22, 0.4], [0.22, 0.4], [-0.22, 0.9], [0.22, 0.9]].forEach(([dx, dz]) => {
      const q = new THREE.Mesh(new THREE.PlaneGeometry(0.38, 0.42), patchMat);
      q.rotation.x = -Math.PI / 2;
      q.position.set(wx + dx + 0.1, 0.02, 1.0 + dz);
      worldGroup.add(q);
    });
    furn(1.28, 0.34, 0, null, (b) => { // lamp on the nightstand
      b(0.12, 0.03, 0.12, 0, 0.52, 0, 0x2a2a28);
      b(0.03, 0.2, 0.03, 0, 0.64, 0, 0x2a2a28);
      b(0.2, 0.15, 0.2, 0, 0.8, 0, 0x6a5a40).rotation.z = 0.12;
      b(0.1, 0.05, 0.06, 0.12, 0.54, 0.05, 0x151515); // dead alarm clock
    });
    // (floor clutter, laundry, takeout, cans, bins and dishes removed: simple rooms read better)
    if (a.id !== "john") {
      const pic = addBox(0.04, 0.4, 0.3, ox + 0.04, 1.75, 1.2, 0x2a2018);
      pic.rotation.x = 0.25;
      addBox(0.02, 0.33, 0.24, ox + 0.07, 1.75, 1.2, 0x5a6a5a).rotation.x = 0.25;
      const stain = addBox(0.02, 1.0, 0.7, ox + 0.03, 1.2, 0.95, 0x1c1a14);
      stain.rotation.x = 0.02;
    }
    addBox(0.7, 0.01, 0.5, ox + 0.9, 0.012, 1.55, 0x1f1a16).rotation.y = 0.4; // stain under the bed
  }

  // ---- trim: baseboards and crown moulding make each flat look finished, in its own colour
  {
    const trim = { apt2: 0xcfc4a0, apt3: 0xd8c6cc, john: 0x1c1010 }[a.id] || 0x8a7a60;
    addBox(2.96, 0.12, 0.03, ox + 1.5, 0.06, 0.03, trim);
    addBox(0.03, 0.12, 3.94, ox + 0.03, 0.06, 2.0, trim);
    addBox(0.03, 0.12, 3.94, ox + 2.97, 0.06, 2.0, trim);
    addBox(0.95, 0.12, 0.03, ox + 0.5, 0.06, 3.97, trim);
    addBox(0.95, 0.12, 0.03, ox + 2.5, 0.06, 3.97, trim);
    addBox(2.96, 0.1, 0.06, ox + 1.5, 2.94, 0.04, trim);
    addBox(0.06, 0.1, 3.94, ox + 0.04, 2.94, 2.0, trim);
    addBox(0.06, 0.1, 3.94, ox + 2.96, 2.94, 2.0, trim);
    addBox(2.96, 0.1, 0.06, ox + 1.5, 2.94, 3.96, trim);
  }
  if (a.id === "apt3") {
    // the collector: a wall of old photographs, dolls on the dresser, a red-shaded lamp, the calendar by the desk
    const pw = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 0.75), new THREE.MeshStandardMaterial({ map: new THREE.CanvasTexture(drawPhotoWall()), roughness: 1 }));
    pw.position.set(ox + 1.5, 1.85, 0.045);
    worldGroup.add(pw);
    [-0.28, 0, 0.28].forEach((dx, i) => {
      const body = addBox(0.1, 0.16, 0.07, ox + 1.95 + dx, 0.96, 0.3, [0x6a3a4a, 0x3a4a6a, 0x5a5a3a][i]);
      body.rotation.y = (i - 1) * 0.5;
      const head = new THREE.Mesh(new THREE.SphereGeometry(0.055, 10, 10), new THREE.MeshStandardMaterial({ color: 0xe0d6c0, roughness: 0.6 }));
      head.position.set(ox + 1.95 + dx, 1.12, 0.3);
      worldGroup.add(head);
    });
    furn(1.4, 3.35, 0, [0.3, 0.3], (b) => {
      b(0.04, 1.5, 0.04, 0, 0.75, 0, 0x2a2018);
      b(0.2, 0.03, 0.2, 0, 0.02, 0, 0x2a2018);
      const sh = b(0.28, 0.22, 0.28, 0, 1.55, 0, 0x7a2018);
      sh.material = new THREE.MeshBasicMaterial({ color: 0x7a2418 });
    });
    const cal = new THREE.Mesh(new THREE.PlaneGeometry(0.36, 0.48), new THREE.MeshStandardMaterial({ map: new THREE.CanvasTexture(drawCalendar()), roughness: 1 }));
    cal.rotation.y = -Math.PI / 2;
    cal.position.set(ox + 2.96, 1.55, 3.4);
    worldGroup.add(cal);
  }
  // ---- damage
  (dmg.ceil || []).forEach(([x, z, w, d]) => {
    addBox(w, 0.02, d, ox + x, WALL_HEIGHT - 0.012, z, 0x020202);
    const flap = addBox(0.5, 0.03, 0.4, ox + x + w / 2, WALL_HEIGHT - 0.22, z, 0x5a5448);
    flap.rotation.z = 0.7;
  });
  const mess = [0x4a463e, 0x5a5448, 0x6a6558, 0x3a2a1c, 0x2c2c2a];
  for (let i = 0; i < Math.ceil(dmg.mess * 0.3); i++) {
    const rx = 0.3 + rnd() * 2.4;
    const rz = 0.3 + rnd() * 3.4;
    const wx = ox + rx;
    if (isWall(wx, rz) || solids.some((s) => wx > s.minX - 0.05 && wx < s.maxX + 0.05 && rz > s.minZ - 0.05 && rz < s.maxZ + 0.05)) continue;
    const s = 0.05 + rnd() * 0.1;
    const m = addBox(s, s * (0.2 + rnd() * 0.5), s * (0.6 + rnd()), wx, s * 0.15, rz, rnd() < 0.3 ? 0x9a9688 : mess[i % mess.length]);
    m.rotation.y = rnd() * 3;
  }
}


// ---- drawers and the fridge open on screen when you search them ------------------------------------
let openAnims = [];
let aptPillow = {};
let aptDoors = {}; // each fridge / cupboard door (they swing open)
let lootMeshes = {};
let doorAnims = [];
function spotOf(h) {
  const parts = h.id.split("_");
  const apt = APT_DEFS.find((a) => a.id === parts[0]);
  const sp = apt && APT_SPOTS.find((s) => s.k === parts[1]);
  return sp ? { apt, sp } : null;
}
function isDoorSpot(so) {
  return !!so && (so.sp.anim === "fridge" || so.sp.anim === "cabdoor");
}
const DOOR_OPEN = -1.9;
function toggleDoor(h) {
  const pv = aptDoors[h.id];
  if (!pv) return;
  if (!state.flags.doorsOpenA) state.flags.doorsOpenA = {};
  const f = state.flags.doorsOpenA;
  f[h.id] = !f[h.id];
  doorAnims = doorAnims.filter((d) => d.pv !== pv);
  pv.rotation.y = f[h.id] ? DOOR_OPEN : 0;
  const light = aptDoors[h.id + "_light"]; if (light) light.intensity = f[h.id] ? light.userData.on : 0;
  playDrawerSound(true);
}
function updateDoorAnims(dt) {
  for (let i = doorAnims.length - 1; i >= 0; i--) {
    const d = doorAnims[i];
    d.t += dt / 0.55;
    const k = Math.min(1, d.t);
    d.pv.rotation.y = d.from + (d.to - d.from) * (k * k * (3 - 2 * k));
    if (k >= 1) {
      const lt = aptDoors[d.id + "_light"];
      if (lt) lt.intensity = d.to ? lt.userData.on : 0;
      doorAnims.splice(i, 1);
    }
  }
}
function playDrawerSound(fridge) {
  if (!audioReady()) return;
  const t = audioCtx.currentTime;
  const n = audioCtx.createBufferSource();
  n.buffer = noiseBuf;
  n.loop = true;
  const bp = audioCtx.createBiquadFilter();
  bp.type = "bandpass";
  bp.Q.value = 3;
  bp.frequency.setValueAtTime(fridge ? 300 : 700, t);
  bp.frequency.linearRampToValueAtTime(fridge ? 520 : 380, t + 0.4);
  const g = audioCtx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(0.16, t + 0.08);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.45);
  n.connect(bp).connect(g).connect(audioCtx.destination);
  n.start(t);
  n.stop(t + 0.5);
  const o = audioCtx.createOscillator();
  const og = audioCtx.createGain();
  o.type = "triangle";
  o.frequency.setValueAtTime(95, t + 0.42);
  o.frequency.exponentialRampToValueAtTime(45, t + 0.55);
  og.gain.setValueAtTime(0.0001, t + 0.4);
  og.gain.linearRampToValueAtTime(0.22, t + 0.43);
  og.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
  o.connect(og).connect(audioCtx.destination);
  o.start(t + 0.4);
  o.stop(t + 0.65);
}
function lootList(h) {
  return (Array.isArray(h.loot) ? h.loot : [h.loot]).filter((x) => x && x !== "none");
}
// what you see inside while it's open
function buildContents(ids) {
  const g = new THREE.Group();
  const mat = (c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.8 });
  ids.forEach((id, i) => {
    const first = g.children.length;
    const it = ITEMS.find((x) => x.id === id) || {};
    const o = i * 0.14 - (ids.length - 1) * 0.07;
    if (it.note) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.008, 0.32), mat(0xf2eedb));
      m.position.set(o, 0.03, 0.02);
      m.rotation.x = 0.55;
      m.rotation.y = 0.12;
      g.add(m);
    } else if (it.key) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.012, 0.025), mat(0xd4b04a));
      m.position.set(o, 0.01, 0);
      m.rotation.y = 0.5;
      const ring = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.012, 0.04), mat(0xd4b04a));
      ring.position.set(-0.06, 0, 0);
      m.add(ring);
      g.add(m);
    } else if (id === "a2Cans") {
      [[-0.07, 0], [0.02, 0.04], [0.09, -0.03]].forEach(([x, z], k) => {
        const c = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.1, 10), mat([0x7a3a2a, 0x8a8a70, 0x4a6a3a][k]));
        c.position.set(x, 0.05, z);
        g.add(c);
      });
    } else if (it.name === "Batteries") {
      const battery = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.12, 10), mat(0x262724)); battery.rotation.z = Math.PI / 2; battery.position.set(o, 0.025, 0); g.add(battery);
      const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.026, 0.035, 10), mat(0x9c4030)); cap.rotation.z = Math.PI / 2; cap.position.set(o + 0.043, 0.025, 0); g.add(cap);
    } else {
      const m = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.04, 0.06), mat(0x8a8068));
      m.position.set(o, 0.02, 0);
      g.add(m);
    }
    for (let n = first; n < g.children.length; n++) g.children[n].userData.lootId = id;
  });
  return g;
}
function startOpenAnim(h) {
  if (openAnims.some(a => a.h && a.h.id === h.id)) return true;
  const so = spotOf(h), sp = so && so.sp, ids = furnitureContents(h).map(it => it.id);
  const G = new THREE.Group(), mat = c => new THREE.MeshStandardMaterial({ color: c, roughness: 0.9 });
  let mover = null, pillow = null, taken = buildContents(ids);
  if (sp && sp.anim === "pillow") {
    pillow = aptPillow[so.apt.id];
    if (!pillow) return false;
    G.position.set(pillow.bx, pillow.by - 0.04, pillow.bz);
    pillow.m.position.set(pillow.bx, pillow.by + 0.22, pillow.bz - 0.12); pillow.m.rotation.x = -0.9;
    G.add(taken);
  } else if (sp) {
    G.position.set(so.apt.ox + sp.fx, sp.y, sp.fz); G.rotation.y = sp.rot;
    if (sp.anim === "drawer") {
      mover = new THREE.Group();
      const front = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.17, 0.03), mat(0x5a432e)); front.position.z = 0.015;
      const tray = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.12, 0.4), mat(0x0c0a08)); tray.position.set(0, -0.01, -0.2);
      const knob = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.03, 0.04), mat(0x9a9a86)); knob.position.set(0, 0, 0.045);
      taken.position.set(0, 0.06, -0.2); mover.add(front, tray, knob, taken); mover.position.z = 0.36; G.add(mover);
    } else { taken.position.set(0, 0.02, -0.12); G.add(taken); }
  } else {
    G.position.set(h.x, h.victim ? 0.28 : 0.5, h.y); G.add(taken);
  }
  worldGroup.add(G); openAnims.push({ G, mover, kind: sp ? sp.anim : "contents", pillow, taken, h });
  return true;
}
function updateOpenAnims() {
  // Open containers stay open; only the visibility of items changes as they are taken.
  for (const a of openAnims) if (a.taken) a.taken.children.forEach(o => {
    o.visible = !o.userData.lootId || !state.inventory[o.userData.lootId];
  });
}


// Someone passes outside Apartment 2 when the power comes on.
function startWindowRun() {
  playHumanStep(6.9, 0.4);
  afterGameplay(() => playHumanStep(5.5, 0.35), 360);
  afterGameplay(() => playHumanStep(4.6, 0.6), 740);
}


// ---- the score: a dark generative piece (music box, bowed swells, a heartbeat) and random things in the walls ----
let musicBus = null;
let musicTimer = 3;
let musicStep = 0;
let beatTimer = 0;
let eventTimer = 25;
const MUSIC_SCALE = [220, 261.63, 311.13, 329.63, 369.99, 440]; // A minor with a flat fifth and a major seventh pull
const MUSIC_CHORDS = [[110, 130.81, 164.81], [87.31, 130.81, 174.61], [82.41, 123.47, 155.56], [110, 138.59, 164.81]];
function ensureMusicBus() {
  if (musicBus || !audioCtx) return;
  const input = audioCtx.createGain();
  const out = audioCtx.createGain();
  out.gain.value = 0.9;
  input.connect(out);
  // a cheap cavern: two feedback delays through a lowpass
  [[0.37, 0.45], [0.53, 0.4]].forEach(([dtm, fb]) => {
    const d = audioCtx.createDelay(1);
    d.delayTime.value = dtm;
    const f = audioCtx.createGain();
    f.gain.value = fb;
    const lp = audioCtx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 1400;
    input.connect(d);
    d.connect(lp).connect(f).connect(d);
    lp.connect(out);
  });
  out.connect(audioCtx.destination);
  musicBus = input;
}
function musicNote(f, t, vol, dur) {
  [[1, 0.5], [2.01, 0.22], [3.02, 0.1]].forEach(([m, v]) => {
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = "sine";
    o.frequency.value = f * m * (1 + (Math.random() - 0.5) * 0.004);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol * v, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur / m);
    o.connect(g).connect(musicBus);
    o.start(t);
    o.stop(t + dur / m + 0.05);
  });
}
function musicSwell(chord, t, vol, dur) {
  const lp = audioCtx.createBiquadFilter();
  lp.type = "lowpass";
  lp.frequency.setValueAtTime(260, t);
  lp.frequency.linearRampToValueAtTime(900, t + dur * 0.6);
  lp.frequency.linearRampToValueAtTime(240, t + dur);
  const g = audioCtx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(vol, t + dur * 0.5);
  g.gain.linearRampToValueAtTime(0.0001, t + dur);
  lp.connect(g).connect(musicBus);
  chord.forEach((f, i) => {
    const o = audioCtx.createOscillator();
    o.type = "sawtooth";
    o.frequency.value = f * (1 + (i - 1) * 0.003);
    o.connect(lp);
    o.start(t);
    o.stop(t + dur + 0.1);
  });
}
function playScoreBeat(vol) {
  const t = audioCtx.currentTime;
  [0, 0.2].forEach((off, i) => {
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = "sine";
    o.frequency.setValueAtTime(70 - i * 12, t + off);
    o.frequency.exponentialRampToValueAtTime(34, t + off + 0.18);
    g.gain.setValueAtTime(0.0001, t + off);
    g.gain.linearRampToValueAtTime(vol * (i ? 0.7 : 1), t + off + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t + off + 0.2);
    o.connect(g).connect(audioCtx.destination);
    o.start(t + off);
    o.stop(t + off + 0.25);
  });
}
let lastEventKind = "";
let lastScareT = -999;
var fakeoutAt = 0;
function markScare() { lastScareT = gameplayMs / 1000; try { threatHit(0.7); } catch (e) {} if (Math.random() < 0.3) fakeoutAt = lastScareT + 10 + Math.random() * 8; /* sometimes a false alarm follows */ if (typeof dir !== "undefined") { dir.heat += 0.25; dir.quiet = Math.max(dir.quiet, 18 + Math.random() * 20); dir.calmFor = 0; } if (typeof joltCamera === "function" && state.phase === "explore") joltCamera(0.7); }
function sinceScare() { return gameplayMs / 1000 - lastScareT; }
// a heavy door shutting somewhere far off in the building
function playDistantSlam() {
  if (!audioReady()) return;
  const t = audioCtx.currentTime;
  const out = audioCtx.createGain(); out.gain.value = 1;
  const lp0 = audioCtx.createBiquadFilter(); lp0.type = "lowpass"; lp0.frequency.value = 900; // far away, through walls
  out.connect(lp0);
  if (audioCtx.createStereoPanner) { const pn = audioCtx.createStereoPanner(); pn.pan.value = (Math.random() < 0.5 ? -1 : 1) * (0.4 + Math.random() * 0.4); lp0.connect(pn); pn.connect(audioCtx.destination); } else lp0.connect(audioCtx.destination);
  const burst = (off, f, type, dur, peak) => {
    const n = audioCtx.createBufferSource(), fl = audioCtx.createBiquadFilter(), g = audioCtx.createGain();
    n.buffer = noiseBuf; n.loop = true; fl.type = type; fl.frequency.value = f;
    g.gain.setValueAtTime(peak, t + off); g.gain.exponentialRampToValueAtTime(0.0001, t + off + dur);
    n.connect(fl).connect(g).connect(out); n.start(t + off); n.stop(t + off + dur + 0.05);
  };
  const o = audioCtx.createOscillator(), og = audioCtx.createGain();
  o.type = "sine"; o.frequency.setValueAtTime(72, t); o.frequency.exponentialRampToValueAtTime(30, t + 0.4);
  og.gain.setValueAtTime(0.0001, t); og.gain.linearRampToValueAtTime(0.5, t + 0.01); og.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
  o.connect(og).connect(out); o.start(t); o.stop(t + 0.55); // the impact
  burst(0, 700, "bandpass", 0.12, 0.34); // the crack of wood on its frame
  burst(0.06, 2200, "highpass", 0.4, 0.07); // the frame rattling
  [[0.35, 0.16], [0.75, 0.1], [1.25, 0.06]].forEach(([off, pk]) => burst(off, 200, "lowpass", 0.7, pk)); // the hall carrying it away
}
// slow footsteps on the floor above: they cross the ceiling, then stop
function playOverhead() {
  if (!audioReady()) return;
  const count = 4 + Math.floor(Math.random() * 4);
  for (let i = 0; i < count; i++) {
    afterGameplay(() => {
      if (!audioReady()) return;
      const t = audioCtx.currentTime;
      const n = audioCtx.createBufferSource();
      const lp = audioCtx.createBiquadFilter();
      const g = audioCtx.createGain();
      n.buffer = noiseBuf;
      lp.type = "lowpass";
      lp.frequency.value = 150;
      g.gain.value = 0.2 * (1 - i / (count + 2));
      n.connect(lp).connect(g).connect(audioCtx.destination);
      n.start(t);
    }, i * (620 + Math.random() * 120));
  }
}
function updateMusic(dt) {
  if (audioCtx) applyHideMuffle(!!state.hiding);
  if (!audioReady() || state.phase !== "explore" && state.phase !== "breaker") return;
  ensureMusicBus();
  if (!musicBus) return;
  const tension = typeof entityTension === "number" ? entityTension : 0;
  const lvl = levelOf(yawObject.position.x);
  const dark = !state.flags.powerOn || lvl === 2 ? 1 : 0.55;
  updateThreatMusic(dt, tension);
  if (state.flags.finale || inStorageRoom(yawObject.position.x, yawObject.position.z)) return; // leave room for encounter cues
  // music box notes, sparser when it's quiet and busier as the thing closes in
  musicTimer -= dt;
  if (musicTimer <= 0) {
    const t = audioCtx.currentTime + 0.05;
    const chord = MUSIC_CHORDS[Math.floor(musicStep / 4) % MUSIC_CHORDS.length];
    if (musicStep % 4 === 0) musicSwell(chord, t, 0.05 * dark, 7);
    const n = MUSIC_SCALE[Math.floor(Math.random() * MUSIC_SCALE.length)] * (Math.random() < 0.25 ? 2 : 1);
    if (Math.random() < 0.8 && tension < 0.7) musicNote(n, t, 0.09 * dark, 2.6); // the sweet notes drop out when it is on you
    if (tension > 0.4 && Math.random() < 0.5) musicNote(n * 1.06, t + 0.12, 0.05, 1.6); // a note a semitone off
    musicStep++;
    musicTimer = (2.4 - tension * 1.6) * (0.7 + Math.random() * 0.8);
  }
  if (fakeoutAt && gameplayMs / 1000 >= fakeoutAt && state.phase === "explore" && !state.hiding && !directorBusy() && state.flags.entitySeen) { fakeoutAt = 0; playFakeout(); }
  // things in the building: a slam far off, footsteps overhead, a knock in the pipes, a light stutter.
  // Random kind and timing each run, never right after a real scare, and never the same thing twice in a row.
  eventTimer -= dt;
  if (eventTimer <= 0 && state.phase === "explore" && !state.transition) {
    const lv = levelOf(yawObject.position.x);
    const kinds = ["slam", "knock", "skitter", "dark", "sting", "steps", "creak", "musicbox", "moan", "scrape", "breath"].filter((k) => k !== lastEventKind && !(k === "steps" && lv === 2) && directorAllow(k));
    if (sinceScare() < 12 || !kinds.length) eventTimer = 4 + Math.random() * 4;
    else {
      eventTimer = Math.random() < 0.12 ? 55 + Math.random() * 30 : Math.random() < 0.3 ? 9 + Math.random() * 9 : 22 + Math.random() * 34 - tension * 12; // sometimes close together, sometimes a long silence
      const k = kinds[Math.floor(Math.random() * kinds.length)];
      lastEventKind = k;
      directorSpend(k);
      if (k === "slam") playDistantSlam();
      else if (k === "knock") { playKnock(); afterGameplay(playKnock, 420 + Math.random() * 300); }
      else if (k === "skitter") playSkitter();
      else if (k === "dark") { scareBlackout = 0.35 + Math.random() * 0.3; joltCamera(0.4); }
      else if (k === "steps") playOverhead();
      else if (k === "creak") playDoorCreak({ creak: 0.7, creakGain: 0.35, creakTone: 1500, noLayers: true });
      else if (k === "musicbox") playMusicBox();
      else if (k === "moan") playMoan();
      else if (k === "scrape") playScrape();
      else if (k === "breath") { playBreathBehind(); markScare(); }
      else { playSting(); markScare(); }
    }
  }
}


// ---- threat music: it tells you something is there before you see it ----
var threatPrev = 0, threatPulseT = 0, riserCool = 0, hitCool = 0;
function updateThreatMusic(dt, tension) {
  riserCool -= dt; hitCool -= dt;
  if (tension > 0.16 && threatPrev <= 0.16 && riserCool <= 0) { playRiser(); riserCool = 9; } // it has noticed you
  if (tension > 0.2) {
    threatPulseT -= dt;
    if (threatPulseT <= 0) { playDreadPulse(tension); threatPulseT = 1.15 - tension * 0.75; } // quickens as it closes
  } else threatPulseT = 0.2;
  if (threatPrev > 0.4 && tension < 0.08 && state.phase === "explore") playRelief(); // it lost you
  threatPrev = tension;
}
function threatHit(k) {
  if (!audioReady() || hitCool > 0 || state.phase !== "explore") return;
  hitCool = 1.5;
  const t = audioCtx.currentTime;
  const o = audioCtx.createOscillator(), g = audioCtx.createGain();
  o.type = "sine";
  o.frequency.setValueAtTime(95, t);
  o.frequency.exponentialRampToValueAtTime(30, t + 0.8);
  g.gain.setValueAtTime(0.3 * k, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
  o.connect(g).connect(audioCtx.destination);
  o.start(t); o.stop(t + 0.95);
  [233.1, 246.9, 277.2, 329.6].forEach((f) => { // a dissonant cluster
    const c = audioCtx.createOscillator(), cg = audioCtx.createGain(), lp = audioCtx.createBiquadFilter();
    c.type = "sawtooth"; c.frequency.value = f;
    lp.type = "lowpass"; lp.frequency.setValueAtTime(2400, t); lp.frequency.exponentialRampToValueAtTime(300, t + 1.3);
    cg.gain.setValueAtTime(0.035 * k, t);
    cg.gain.exponentialRampToValueAtTime(0.0001, t + 1.4);
    c.connect(lp).connect(cg).connect(audioCtx.destination);
    c.start(t); c.stop(t + 1.45);
  });
}
function playRiser() {
  if (!audioReady()) return;
  const t = audioCtx.currentTime, d = 2.2;
  const lp = audioCtx.createBiquadFilter(), g = audioCtx.createGain();
  lp.type = "lowpass";
  lp.frequency.setValueAtTime(300, t);
  lp.frequency.exponentialRampToValueAtTime(3000, t + d);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.07, t + d);
  g.gain.linearRampToValueAtTime(0.0001, t + d + 0.08);
  lp.connect(g).connect(audioCtx.destination);
  [1, 1.012].forEach((m) => {
    const o = audioCtx.createOscillator();
    o.type = "sawtooth";
    o.frequency.setValueAtTime(110 * m, t);
    o.frequency.exponentialRampToValueAtTime(440 * m, t + d);
    o.connect(lp); o.start(t); o.stop(t + d + 0.1);
  });
}
function playDreadPulse(k) {
  if (!audioReady()) return;
  const t = audioCtx.currentTime;
  [[52, 0.16], [73.4, 0.05]].forEach(([f, v]) => { // a low thump with a tritone-ish grind over it
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = "sine"; o.frequency.setValueAtTime(f * 1.4, t); o.frequency.exponentialRampToValueAtTime(f, t + 0.12);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(v * k, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
    o.connect(g).connect(audioCtx.destination);
    o.start(t); o.stop(t + 0.55);
  });
}
function playRelief() {
  if (!audioReady()) return;
  ensureMusicBus();
  if (musicBus) musicSwell(MUSIC_CHORDS[0], audioCtx.currentTime + 0.1, 0.06, 5); // the pressure lets go
}

// ---- the director: a tension budget so scares come in waves, with guaranteed quiet between them ----
// Every optional scare (ambient events, watchers, eyes) asks permission. Big ones spend a lot of "heat" and start a lull.
// Heat drains over time; the longer it's been calm, the more the cap loosens, so it never goes dead for long.
const dir = { heat: 0, quiet: 20, calmFor: 0, recent: [] };
const KIND_COST = { slam: 0.35, knock: 0.2, skitter: 0.25, dark: 0.4, sting: 0.45, steps: 0.2, creak: 0.12, musicbox: 0.1, moan: 0.2, scrape: 0.2, breath: 0.4, watcher: 0.5, eyes: 0.3 };
function directorBusy() {
  if (typeof entityTension === "number" && entityTension > 0.12) return true; // something's already hunting you
  if (typeof husks !== "undefined") {
    const p = yawObject.position;
    if (husks.some((h) => h.mode === "awake" && !h.fleeing && Math.hypot(h.x - p.x, h.z - p.z) < 16)) return true;
  }
  return !!state.hiding;
}
function directorAllow(kind) {
  if (directorBusy()) return false;
  const cost = KIND_COST[kind] || 0.3, major = cost >= 0.35;
  if (dir.quiet > 0 && (major || cost > 0.2) && Math.random() > 0.05) return false; // the lull; 5% of the time it breaks early, on purpose
  const cap = 0.75 + Math.min(0.5, dir.calmFor / 120 * 0.5);
  if (dir.heat + cost > cap) return false;
  if (dir.recent.slice(-2).includes(kind)) return false; // never the same trick three times running
  return true;
}
function directorSpend(kind) {
  const cost = KIND_COST[kind] || 0.3;
  dir.heat += cost;
  dir.recent.push(kind); if (dir.recent.length > 6) dir.recent.shift();
  if (cost >= 0.35) { dir.quiet = 22 + Math.random() * 30; dir.calmFor = 0; }
}
function updateDirector(dt) {
  if (state.phase !== "explore") return;
  dir.heat = Math.max(0, dir.heat - dt * 0.025);
  dir.quiet = Math.max(0, dir.quiet - dt);
  dir.calmFor += dt;
}
function resetDirector() { dir.heat = 0; dir.quiet = 20; dir.calmFor = 0; dir.recent = []; }

// ---- camera jolt: a flinch, as if Maria jumped. Scares call joltCamera(); it kicks the view up, drops it, and rings out. ----
let joltT = 9, joltMag = 0, joltAppliedP = 0, joltAppliedY = 0;
function joltCamera(mag) {
  if (state.settings.shake === false) return; // comfort option
  joltT = 0;
  joltMag = Math.max(joltMag * Math.exp(-joltT * 7), mag || 1);
}
var stepZ = 0; // the camera pushes in as you step into a locker, and out as you leave
let swayX = 0, swayY = 0, lastYaw = null, lastPitch = 0;
// the beam trails a fast turn and settles back, and sways a little with every step
function updateFlashSway(dt) {
  const yaw = yawObject.rotation.y, pit = camera.rotation.x;
  if (lastYaw === null) { lastYaw = yaw; lastPitch = pit; }
  let dy = yaw - lastYaw; if (dy > Math.PI) dy -= 2 * Math.PI; if (dy < -Math.PI) dy += 2 * Math.PI;
  const dp = pit - lastPitch; lastYaw = yaw; lastPitch = pit;
  swayX = Math.max(-0.3, Math.min(0.3, swayX + dy * 1.0)); swayY = Math.max(-0.3, Math.min(0.3, swayY - dp * 1.0));
  const k = Math.exp(-dt * 8); swayX *= k; swayY *= k;
  flashlightLight.target.position.set(swayX + Math.sin(bobPhase) * 0.03 * bobAmp, swayY + Math.sin(bobPhase * 2) * 0.02 * bobAmp, -1);
}
function updateJolt(dt) {
  stepZ *= Math.exp(-dt * 9); camera.position.z = Math.abs(stepZ) < 0.002 ? 0 : stepZ;
  camera.rotation.x -= joltAppliedP; camera.position.y -= joltAppliedY;
  joltAppliedP = joltAppliedY = 0;
  if (joltT > 1.4) { joltMag = 0; return; }
  joltT += dt;
  const env = Math.exp(-joltT * 6.5);
  joltAppliedP = joltMag * 0.085 * env * Math.cos(joltT * 20);          // head snaps up, then wobbles
  joltAppliedY = -joltMag * 0.13 * env * (0.5 + 0.5 * Math.cos(joltT * 17)); // body drops, then recovers
  camera.rotation.x += joltAppliedP; camera.position.y += joltAppliedY;
}

// ---- eyes in the dark: pairs of them stare from the edge of the light. Shine a light on one, walk at it, or stare back and it's gone. ----
const eyeSet = { list: [], cd: 12 };
function makeEyes(level) {
  const g = new THREE.Group();
  const col = level === 2 ? 0xff3a20 : Math.random() < 0.5 ? 0xffe6a0 : 0xe8f4ff;
  const m = new THREE.MeshBasicMaterial({ color: col, fog: false });
  const sz = 0.025 + Math.random() * 0.02, gap = 0.06 + Math.random() * 0.05;
  [-gap, gap].forEach((x) => {
    const e = new THREE.Mesh(new THREE.SphereGeometry(sz, 8, 6), m);
    e.scale.set(1.5, 0.85, 0.6); e.position.x = x; g.add(e);
    const halo = new THREE.Mesh(new THREE.CircleGeometry(sz * 3.2, 12), new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.16, depthWrite: false, fog: false }));
    halo.position.set(x, 0, 0.01); g.add(halo);
  });
  return g;
}
function removeEyes(o, quiet) {
  scene.remove(o.mesh);
  eyeSet.list = eyeSet.list.filter((x) => x !== o);
  eyeSet.cd = 10 + Math.random() * 18;
  if (!quiet && audioReady()) { const t = audioCtx.currentTime, a = audioCtx.createOscillator(), g = audioCtx.createGain(); a.type = "sine"; a.frequency.setValueAtTime(240, t); a.frequency.exponentialRampToValueAtTime(70, t + 0.25); g.gain.setValueAtTime(0.12, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.3); a.connect(g).connect(audioCtx.destination); a.start(t); a.stop(t + 0.32); }
}
function updateEyes(dt) {
  const L = eyeSet.list;
  const p = yawObject.position, lvl = levelOf(p.x);
  const blocked = lvl < 2 || state.phase !== "explore" || state.transition || state.hiding || isOutside() || state.flags.finale;
  if (blocked) { L.slice().forEach((o) => removeEyes(o, true)); return; }
  const fx = -Math.sin(yawObject.rotation.y), fz = -Math.cos(yawObject.rotation.y);
  const beamOn = state.flashlightOn && flashlightCurrentIntensity > 1;
  L.slice().forEach((o) => {
    o.life += dt;
    const dx = o.x - p.x, dz = o.z - p.z, d = Math.hypot(dx, dz) || 1;
    const dot = (dx * fx + dz * fz) / d;
    o.mesh.rotation.y = Math.atan2(-dx, -dz);
    // fade in, and an occasional slow blink
    const k = Math.min(1, o.life / 0.6);
    o.blink -= dt;
    let sy = k;
    if (o.blink < 0.14 && o.blink > 0) sy = 0.06;
    else if (o.blink <= 0) o.blink = 2.2 + Math.random() * 4;
    o.mesh.scale.set(1, Math.max(0.05, sy), 1);
    const lit = beamOn && dot > Math.cos(0.4) && d < 15 && hasLineOfSight(p.x, p.z, o.x, o.z);
    o.lit = lit ? o.lit + dt : 0;
    o.stare = dot > 0.985 ? o.stare + dt : 0;
    if (o.lit > 0.12 || o.stare > 1.6 || d < 3.2 || o.life > 16 || lvl !== o.lvl) removeEyes(o, o.life < 0.7);
  });
  if (L.length >= 2) return;
  eyeSet.cd -= dt;
  if (eyeSet.cd > 0 || sinceScare() < 5 || !state.inventory.flashlight || !directorAllow("eyes")) return;
  for (let i = 0; i < 26; i++) {
    const a = yawObject.rotation.y + (Math.random() - 0.5) * 2.4 + Math.PI; // somewhere in front of you, outside the beam's centre
    const r = 5 + Math.random() * 8;
    const x = p.x + -Math.sin(a - Math.PI) * r, z = p.z + -Math.cos(a - Math.PI) * r;
    if (levelOf(x) !== lvl || isWall(x, z) || !canStand(x, z) || !hasLineOfSight(p.x, p.z, x, z)) continue;
    const dx = x - p.x, dz = z - p.z, d = Math.hypot(dx, dz);
    const dot = (dx * fx + dz * fz) / d;
    if (dot < 0.25 || (beamOn && dot > Math.cos(0.5))) continue; // visible, but not in the light
    const mesh = makeEyes(lvl);
    mesh.position.set(x, 0.55 + Math.random() * 1.3, z);
    scene.add(mesh);
    directorSpend("eyes");
    L.push({ mesh, x, z, lvl, life: 0, blink: 1 + Math.random() * 3, lit: 0, stare: 0 });
    return;
  }
  eyeSet.cd = 3;
}

// ---- more things in the dark: a dying music box, a distant moan, something dragged, breath behind you ----
function playMusicBox() {
  if (!audioReady()) return;
  const t0 = audioCtx.currentTime;
  const notes = [659.25, 587.33, 523.25, 493.88, 523.25, 440.0, 392.0, 440.0, 349.23, 329.63];
  const lp = audioCtx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 2600;
  const out = audioCtx.createGain(); out.gain.value = 0.55; lp.connect(out).connect(audioCtx.destination);
  let at = t0;
  notes.forEach((f, i) => {
    const slow = 1 + i * i * 0.012; // the mechanism winds down
    const fr = f * (1 - i * 0.004) * (1 + (Math.random() - 0.5) * 0.012); // and goes flat and out of tune
    at += 0.42 * slow;
    [1, 2.01].forEach((m, k) => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = k ? "sine" : "triangle"; o.frequency.value = fr * m;
      g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(0.07 / (k + 1), at + 0.004); g.gain.exponentialRampToValueAtTime(0.0001, at + 1.3);
      o.connect(g).connect(lp); o.start(at); o.stop(at + 1.35);
    });
  });
}
function playMoan() {
  if (!audioReady()) return;
  const t = audioCtx.currentTime, dur = 2.8;
  const o = audioCtx.createOscillator(), vib = audioCtx.createOscillator(), vg = audioCtx.createGain(), g = audioCtx.createGain();
  o.type = "sawtooth"; o.frequency.setValueAtTime(150, t); o.frequency.linearRampToValueAtTime(95, t + dur);
  vib.frequency.value = 5.5; vg.gain.value = 5; vib.connect(vg).connect(o.frequency);
  const f1 = audioCtx.createBiquadFilter(), f2 = audioCtx.createBiquadFilter();
  f1.type = f2.type = "bandpass"; f1.Q.value = f2.Q.value = 7;
  f1.frequency.setValueAtTime(700, t); f1.frequency.linearRampToValueAtTime(380, t + dur);
  f2.frequency.setValueAtTime(1150, t); f2.frequency.linearRampToValueAtTime(800, t + dur);
  g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.14, t + 0.9); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(f1); o.connect(f2); f1.connect(g); f2.connect(g); g.connect(audioCtx.destination);
  o.start(t); vib.start(t); o.stop(t + dur + 0.1); vib.stop(t + dur + 0.1);
}
function playScrape() {
  if (!audioReady()) return;
  const t = audioCtx.currentTime, dur = 2.2;
  const n = audioCtx.createBufferSource(), bp = audioCtx.createBiquadFilter(), g = audioCtx.createGain();
  n.buffer = noiseBuf; n.loop = true;
  bp.type = "bandpass"; bp.Q.value = 3.5; bp.frequency.setValueAtTime(320, t); bp.frequency.linearRampToValueAtTime(190, t + dur);
  g.gain.setValueAtTime(0.0001, t);
  for (let k = 0; k < 9; k++) { const a = t + 0.1 + k * 0.23; g.gain.linearRampToValueAtTime(0.1 + Math.random() * 0.1, a); g.gain.linearRampToValueAtTime(0.02, a + 0.14); }
  g.gain.linearRampToValueAtTime(0.0001, t + dur);
  n.connect(bp).connect(g).connect(audioCtx.destination); n.start(t); n.stop(t + dur + 0.05);
}
function playBreathBehind() {
  if (!audioReady()) return;
  const t = audioCtx.currentTime;
  for (let k = 0; k < 3; k++) {
    const at = t + k * 1.5;
    const n = audioCtx.createBufferSource(), bp = audioCtx.createBiquadFilter(), g = audioCtx.createGain();
    n.buffer = noiseBuf; n.loop = true;
    bp.type = "bandpass"; bp.frequency.setValueAtTime(700, at); bp.frequency.linearRampToValueAtTime(1100, at + 0.6); bp.Q.value = 1.2;
    g.gain.setValueAtTime(0.0001, at); g.gain.linearRampToValueAtTime(0.16, at + 0.55); g.gain.linearRampToValueAtTime(0.0001, at + 0.75);
    g.gain.linearRampToValueAtTime(0.1, at + 1.05); g.gain.linearRampToValueAtTime(0.0001, at + 1.4); // in... and out
    n.connect(bp).connect(g).connect(audioCtx.destination); n.start(at); n.stop(at + 1.45);
  }
}

// ---- atmosphere: dust drifting in the flashlight beam, and film grain over everything ----
const DUST_N = 160;
let dustPts = null;
const dustPos = new Float32Array(DUST_N * 3);
const dustCol = new Float32Array(DUST_N * 3);
const dustVel = new Float32Array(DUST_N * 3);
let dustPosAttr = null;
let dustColAttr = null;
function respawnDust(i) {
  const p = yawObject.position;
  for (let tries = 0; tries < 6; tries++) {
    const dist = 1.5 + Math.random() * 4.6;
    const ang = yawObject.rotation.y + (Math.random() - 0.5) * 0.9;
    const x = p.x - Math.sin(ang) * dist;
    const z = p.z - Math.cos(ang) * dist;
    if (isWall(x, z)) continue;
    dustPos[i * 3] = x;
    dustPos[i * 3 + 1] = 0.3 + Math.random() * 2.4;
    dustPos[i * 3 + 2] = z;
    return;
  }
  dustPos[i * 3 + 1] = -50;
}
function dustSprite() {
  const c = document.createElement("canvas");
  c.width = c.height = 32;
  const x = c.getContext("2d");
  const gr = x.createRadialGradient(16, 16, 0, 16, 16, 16);
  gr.addColorStop(0, "rgba(255,255,255,1)");
  gr.addColorStop(1, "rgba(255,255,255,0)");
  x.fillStyle = gr;
  x.fillRect(0, 0, 32, 32);
  return new THREE.CanvasTexture(c);
}
function initDust() {
  try {
    for (let i = 0; i < DUST_N; i++) {
      dustVel[i * 3] = (Math.random() - 0.5) * 0.06;
      dustVel[i * 3 + 1] = -0.01 - Math.random() * 0.03;
      dustVel[i * 3 + 2] = (Math.random() - 0.5) * 0.06;
      dustPos[i * 3 + 1] = -50;
    }
    const geo = new THREE.BufferGeometry();
    dustPosAttr = new THREE.BufferAttribute(dustPos, 3);
    dustColAttr = new THREE.BufferAttribute(dustCol, 3);
    geo.setAttribute("position", dustPosAttr);
    geo.setAttribute("color", dustColAttr);
    dustPts = new THREE.Points(geo, new THREE.PointsMaterial({ size: 0.013, map: dustSprite(), vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }));
    dustPts.frustumCulled = false;
    scene.add(dustPts);
  } catch (e) {
    dustPts = null;
  }
}
initDust();
function updateDust(dt) {
  if (!dustPts || !dustPosAttr) return;
  const p = yawObject.position;
  const on = state.flashlightOn && flashlightCurrentIntensity > 1 && state.phase === "explore";
  const fx = -Math.sin(yawObject.rotation.y);
  const fz = -Math.cos(yawObject.rotation.y);
  for (let i = 0; i < DUST_N; i++) {
    const k = i * 3;
    dustPos[k] += dustVel[k] * dt + Math.sin(gameplayMs / 900 + i) * 0.0006;
    dustPos[k + 1] += dustVel[k + 1] * dt;
    dustPos[k + 2] += dustVel[k + 2] * dt;
    const dx = dustPos[k] - p.x, dz = dustPos[k + 2] - p.z;
    const d = Math.hypot(dx, dz);
    if (d > 6.5 || dustPos[k + 1] < 0.1 || d < 1.0 || (dx * fx + dz * fz) / (d || 1) < 0.55 || isWall(dustPos[k], dustPos[k + 2])) respawnDust(i);
    // lit only inside the beam, brighter nearer the light
    let b = 0;
    if (on) {
      const dir = (dx * fx + dz * fz) / (d || 1);
      const cone = Math.max(0, (dir - 0.78) / 0.22);
      b = cone * Math.max(0, 1 - d / 6.5) * 0.4;
    }
    dustCol[k] = b; dustCol[k + 1] = b * 0.95; dustCol[k + 2] = b * 0.85;
  }
  dustPosAttr.needsUpdate = true;
  dustColAttr.needsUpdate = true;
}
(function initGrain() {
  try {
    const cv = document.getElementById("grain");
    if (!cv || !cv.getContext) return;
    cv.width = 480;
    cv.height = 270;
    const ctx = cv.getContext("2d");
    const frames = [];
    for (let f = 0; f < 5; f++) {
      const img = ctx.createImageData(480, 270);
      for (let i = 0; i < img.data.length; i += 4) {
        const v = 90 + Math.random() * 110;
        img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
        img.data[i + 3] = 255;
      }
      frames.push(img);
    }
    let n = 0;
    const timer = setInterval(() => {
      if (canAdvanceWorld()) ctx.putImageData(frames[(n = (n + 1) % frames.length)], 0, 0);
    }, 85);
    if (timer && timer.unref) timer.unref();
  } catch (e) {}
})();

// ---- post-processing: bloom, light shafts from the flashlight, lens dirt, a touch of chromatic fringe ----
function initPost() {
  try {
    const V = THREE.Vector2;
    const size = renderer.getDrawingBufferSize(new V());
    const mkRT = (w, h, ms) => new THREE.WebGLRenderTarget(Math.max(2, w | 0), Math.max(2, h | 0), { type: THREE.HalfFloatType, samples: ms ? 4 : 0, depthBuffer: !!ms });
    const rtScene = mkRT(size.x, size.y, true);
    const rtA = mkRT(size.x / 2, size.y / 2, false);
    const rtB = mkRT(size.x / 2, size.y / 2, false);
    const vert = "varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }";
    const mat = (frag, uniforms, extra) => new THREE.ShaderMaterial(Object.assign({ vertexShader: vert, fragmentShader: frag, uniforms, depthTest: false, depthWrite: false }, extra || {}));
    const bright = mat("varying vec2 vUv; uniform sampler2D tIn; void main(){ vec3 c = texture2D(tIn, vUv).rgb; float l = dot(c, vec3(0.299, 0.587, 0.114)); gl_FragColor = vec4(c * smoothstep(0.9, 2.0, l), 1.0); }", { tIn: { value: null } });
    const blur = mat("varying vec2 vUv; uniform sampler2D tIn; uniform vec2 dir; void main(){ vec3 s = texture2D(tIn, vUv).rgb * 0.227027; s += (texture2D(tIn, vUv + dir * 1.3846).rgb + texture2D(tIn, vUv - dir * 1.3846).rgb) * 0.316216; s += (texture2D(tIn, vUv + dir * 3.2308).rgb + texture2D(tIn, vUv - dir * 3.2308).rgb) * 0.070270; gl_FragColor = vec4(s, 1.0); }", { tIn: { value: null }, dir: { value: new V() } });
    const shaft = mat("varying vec2 vUv; uniform sampler2D tIn; uniform vec2 center; void main(){ vec2 d = (center - vUv) / 22.0; vec2 p = vUv; vec3 acc = vec3(0.0); float w = 1.0; for (int i = 0; i < 22; i++) { p += d; acc += texture2D(tIn, p).rgb * w; w *= 0.93; } gl_FragColor = vec4(acc / 9.0, 1.0); }", { tIn: { value: null }, center: { value: new V(0.5, 0.5) } });
    // lens dirt: soft smudges and a couple of streaks
    const dc = document.createElement("canvas");
    dc.width = dc.height = 512;
    const dx = dc.getContext("2d");
    dx.fillStyle = "#000";
    dx.fillRect(0, 0, 512, 512);
    for (let i = 0; i < 46; i++) {
      const px = Math.random() * 512, py = Math.random() * 512, r = 18 + Math.random() * 70;
      const gr = dx.createRadialGradient(px, py, 0, px, py, r);
      const a = 0.12 + Math.random() * 0.4;
      gr.addColorStop(0, "rgba(255,255,255," + a + ")");
      gr.addColorStop(1, "rgba(255,255,255,0)");
      dx.fillStyle = gr;
      dx.fillRect(px - r, py - r, r * 2, r * 2);
    }
    dx.strokeStyle = "rgba(255,255,255,0.12)";
    dx.lineWidth = 3;
    for (let i = 0; i < 8; i++) { dx.beginPath(); dx.moveTo(Math.random() * 512, Math.random() * 512); dx.lineTo(Math.random() * 512, Math.random() * 512); dx.stroke(); }
    const dirt = new THREE.CanvasTexture(dc);
    const compFrag = [
      "varying vec2 vUv; uniform sampler2D tScene, tBloom, tShaft, tDirt; uniform float uShaft, uBloom, uFear, uTime;",
      "void main(){",
      "  vec2 uv = vUv + vec2(sin(vUv.y * 38.0 + uTime * 7.0), cos(vUv.x * 31.0 + uTime * 6.0)) * 0.0022 * uFear;",
      // Reduce calm-state color fringing; keep the original full-fear offset.
      "  vec2 off = (vUv - 0.5) * mix(0.0015, 0.0175, uFear);",
      "  vec3 col = vec3(texture2D(tScene, uv + off).r, texture2D(tScene, uv).g, texture2D(tScene, uv - off).b);",
      "  vec3 bl = texture2D(tBloom, vUv).rgb;",
      "  float dirtV = texture2D(tDirt, vUv).r;",
      "  col += bl * uBloom * (1.0 + dirtV * 3.2);",
      "  col += texture2D(tShaft, vUv).rgb * uShaft * vec3(1.0, 0.93, 0.8);",
      "  float lum = dot(col, vec3(0.299, 0.587, 0.114));",
      "  col = mix(col, vec3(lum), 0.12 + uFear * 0.25);",
      "  col *= mix(vec3(0.86, 1.0, 1.1), vec3(1.1, 1.0, 0.86), smoothstep(0.02, 0.55, lum));",
      "  col = (col - 0.18) * 1.12 + 0.18;",
      // smoothstep requires ascending bounds; invert its result for the vignette.
      "  col *= mix(0.5 - uFear * 0.22, 1.0, 1.0 - smoothstep(0.28, 1.0, length(vUv - 0.5) * 1.35));",
      "  gl_FragColor = vec4(col, 1.0);",
      "#include <tonemapping_fragment>",
      "#include <colorspace_fragment>",
      "}",
    ].join("\n");
    const comp = mat(compFrag, { tScene: { value: rtScene.texture }, tBloom: { value: rtA.texture }, tShaft: { value: rtB.texture }, tDirt: { value: dirt }, uShaft: { value: 0 }, uBloom: { value: 0.5 }, uFear: { value: 0 }, uTime: { value: 0 } }, { toneMapped: true });
    const quadScene = new THREE.Scene();
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), comp);
    quad.frustumCulled = false;
    quadScene.add(quad);
    const quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    let shaftK = 0, fearK = 0;
    const fearEl = document.getElementById("fear-vignette") || document.body;
    const pass = (m, target) => {
      quad.material = m;
      renderer.setRenderTarget(target);
      renderer.render(quadScene, quadCam);
    };
    return {
      resize() {
        const s = renderer.getDrawingBufferSize(new V());
        rtScene.setSize(Math.max(2, s.x | 0), Math.max(2, s.y | 0));
        rtA.setSize(Math.max(2, (s.x / 2) | 0), Math.max(2, (s.y / 2) | 0));
        rtB.setSize(Math.max(2, (s.x / 2) | 0), Math.max(2, (s.y / 2) | 0));
      },
      render(dt) {
        renderer.setRenderTarget(rtScene);
        renderer.render(scene, camera);
        const w = rtA.width, h = rtA.height;
        bright.uniforms.tIn.value = rtScene.texture;
        pass(bright, rtA);
        for (let i = 0; i < 2; i++) { // two soft blur passes, wider the second time
          blur.uniforms.tIn.value = rtA.texture;
          blur.uniforms.dir.value.set((1 + i) / w, 0);
          pass(blur, rtB);
          blur.uniforms.tIn.value = rtB.texture;
          blur.uniforms.dir.value.set(0, (1 + i) / h);
          pass(blur, rtA);
        }
        shaftK += ((state.flashlightOn && state.phase === "explore" ? 1 : 0) - shaftK) * Math.min(1, dt * 5);
        shaft.uniforms.tIn.value = rtA.texture;
        shaft.uniforms.center.value.set(0.5, 0.52);
        pass(shaft, rtB);
        comp.uniforms.uShaft.value = 0.5 * shaftK * (1 - 0.9 * beamClose);
        comp.uniforms.uBloom.value = 0.5 * (1 - 0.6 * beamClose);
        fearK += ((parseFloat(fearEl.style.opacity) || 0) - fearK) * Math.min(1, dt * 6);
        comp.uniforms.uFear.value = Math.min(1, fearK);
        comp.uniforms.uTime.value += dt;
        pass(comp, null);
      },
    };
  } catch (e) {
    console.warn("post-processing unavailable", e);
    return null;
  }
}
postFX = initPost();

// The first clear look at the stalker is under the lower-level work light.
const FINALE = { start: { x: 51.7, y: 16.5, yaw: -Math.PI / 2 }, gateX: 54.85, lamp: { x: 60.5, z: 16.5 }, boss: { x: 62.1, z: 16.5 } };
const JOHN_FIGHT = { hits: 3, playerHits: 3, windup: 0.78, lunge: 0.3, recovery: 1.38, lightStagger: 1.55 };
let finale = null, finaleSet = null;

function newFinalEncounter() {
  return {
    mode: "lurk", t: 0, timer: 0, x: FINALE.boss.x, z: FINALE.boss.z, mesh: null, path: null, repath: 0,
    hp: JOHN_FIGHT.hits, playerHits: 0, facing: -Math.PI / 2, flashCooldown: 0, strikeLock: 0, gateLeft: 0, gateCooldown: 0, bootTimer: 0,
  };
}

function restoreFinalEncounter(record) {
  const previousWin = ["won", "dying"].includes(record.data.mode);
  const mode = previousWin ? "downed" : record.data.mode === "arrive" ? "lurk" : record.data.mode;
  const mesh = record.model || previousWin ? makeJohn() : null;
  const saved = restoreCreature(record, mesh);
  finale = { ...newFinalEncounter(), ...saved, mode };
  if (mode === "lurk" && !Number.isFinite(saved.hp)) {
    finale.x = FINALE.boss.x;
    finale.z = FINALE.boss.z;
  }
  if (previousWin) {
    finale.hp = 0;
    finale.mesh.visible = true;
    scene.add(finale.mesh);
    state.flags.johnRevealed = true;
    delete state.flags.finaleWon;
  }
  if (finale.mesh) poseJohn(finale, 0);
}

function makeJohn() {
  const figure = new THREE.Group(), torso = new THREE.Group(), head = new THREE.Group();
  figure.add(torso);
  torso.add(head);
  head.position.set(0, 1.60, 0.075);
  const mat = (color) => new THREE.MeshStandardMaterial({ color, roughness: 0.88 });
  const coat = mat(0x343132), collar = mat(0x252424), pants = mat(0x26272a);
  const leather = mat(0x17181b), skin = mat(0xab8b75), hair = mat(0x39271e);
  const blood = mat(0x541418), shade = mat(0x241916), pupil = mat(0x161a17), eye = mat(0xc7b8a5);
  const ball = new THREE.SphereGeometry(1, 14, 10);
  const part = (parent, material, x, y, z, w, h, d) => {
    const mesh = new THREE.Mesh(ball, material);
    mesh.position.set(x, y, z);
    mesh.scale.set(w, h, d);
    parent.add(mesh);
    return mesh;
  };
  const jacket = new THREE.Mesh(new THREE.CylinderGeometry(0.275, 0.224, 0.69, 12), coat);
  jacket.position.y = 1.20;
  jacket.scale.z = 0.61;
  torso.add(jacket);
  part(torso, collar, 0, 1.51, 0.048, 0.135, 0.082, 0.133);
  part(torso, skin, 0, 1.596, 0.075, 0.055, 0.092, 0.057);
  part(torso, coat, 0, 0.93, -0.018, 0.25, 0.15, 0.13);
  part(torso, blood, 0.12, 1.13, 0.124, 0.077, 0.115, 0.024);
  part(torso, blood, -0.14, 1.37, 0.118, 0.055, 0.051, 0.027);
  part(head, skin, 0, 0.142, 0.015, 0.117, 0.151, 0.093);
  part(head, skin, 0, 0.067, 0.049, 0.09, 0.074, 0.073);
  part(head, hair, 0, 0.237, -0.009, 0.117, 0.072, 0.096);
  part(head, skin, 0, 0.133, 0.103, 0.027, 0.049, 0.032);
  part(head, shade, 0, 0.073, 0.108, 0.042, 0.01, 0.011);
  part(head, blood, -0.076, 0.113, 0.081, 0.017, 0.037, 0.013);
  const arms = [], legs = [];
  for (const side of [-1, 1]) {
    part(head, skin, 0.111 * side, 0.138, 0.004, 0.018, 0.03, 0.018);
    part(head, shade, 0.047 * side, 0.167, 0.092, 0.037, 0.019, 0.017);
    part(head, eye, 0.042 * side, 0.161, 0.102, 0.024, 0.011, 0.011);
    part(head, pupil, 0.041 * side, 0.161, 0.110, 0.009, 0.01, 0.005);
    const arm = new THREE.Group(), leg = new THREE.Group();
    arm.position.set(side * 0.245, 1.435, -0.005);
    arm.rotation.z = side * 0.14;
    torso.add(arm);
    part(arm, coat, 0, -0.175, 0, 0.10, 0.215, 0.093);
    part(arm, skin, 0, -0.414, 0.015, 0.052, 0.094, 0.047);
    leg.position.set(side * 0.12, 0.92, -0.017);
    figure.add(leg);
    part(leg, pants, 0, -0.36, 0.008, 0.095, 0.407, 0.09);
    part(leg, leather, 0, -0.84, 0.058, 0.086, 0.073, 0.15);
    arms.push(arm);
    legs.push(leg);
  }
  figure.name = "John";
  figure.userData = { torso, head, arms, legs };
  return figure;
}

function animateJohn(figure, t, pace, shielding, mode = "chase", k = 0) {
  const { torso, head, arms, legs } = figure.userData;
  const stride = Math.sin(t * 8.5) * Math.min(0.65, pace * 0.25);
  torso.rotation.x = shielding ? -0.25 : Math.min(0.17, pace * 0.07);
  torso.position.y = Math.abs(stride) * 0.035;
  head.rotation.x = shielding ? -0.3 : -torso.rotation.x * 0.6;
  arms.forEach((arm, index) => {
    arm.rotation.x = shielding ? -1.17 - index * 0.17 : (index ? -1 : 1) * stride * 0.73;
    legs[index].rotation.x = (index ? 1 : -1) * stride;
  });
  torso.rotation.z = 0;
  figure.rotation.z = 0;
  if (mode === "windup") {
    torso.rotation.x = -0.29 * k;
    arms[1].rotation.x = -2.18 * k;
    arms[0].rotation.x = -0.65 * k;
  } else if (mode === "lunge") {
    torso.rotation.x = 0.49;
    arms[1].rotation.x = -1.86 + 0.8 * k;
    arms[0].rotation.x = -1.28;
  } else if (mode === "recover") {
    torso.rotation.x = 0.51 * (1 - k);
    arms[1].rotation.x = -0.75 * (1 - k);
  } else if (mode === "stagger" && !shielding) {
    torso.rotation.z = -0.26 * (1 - k);
    arms[0].rotation.x = -0.95 * (1 - k);
  } else if (mode === "downed") {
    torso.position.y = -0.46;
    torso.rotation.x = 0.44;
    head.rotation.x = -0.25;
    legs[0].rotation.x = 1.07;
    legs[1].rotation.x = -0.83;
    arms[0].rotation.x = -0.41;
  } else if (mode === "dead") {
    figure.rotation.z = 1.52 * k;
    torso.rotation.x = 0.14 * k;
  }
}

function poseJohn(john, pace) {
  const poseTime = { windup: JOHN_FIGHT.windup, lunge: JOHN_FIGHT.lunge, recover: JOHN_FIGHT.recovery,
    stagger: john.shielding ? JOHN_FIGHT.lightStagger : 0.6, dead: 0.72 }[john.mode];
  const progress = poseTime ? THREE.MathUtils.clamp(1 - john.timer / poseTime, 0, 1) : 0;
  john.mesh.position.set(john.x, 0, john.z);
  john.mesh.rotation.y = john.facing;
  animateJohn(john.mesh, john.t, pace, Boolean(john.shielding), john.mode, progress);
}

function startFinale() {
  state.flags.finale = true;
  state.entity.mode = "done";
  entityGroup.visible = false;
  husks.forEach((h) => { h.mesh.visible = false; });
  clearFinaleBoss();
  // the second ride: you turn the key, and the car goes down past the floor you know
  playElevatorRide({ from: "2", to: "B" }, () => {
    finale = newFinalEncounter();
    startTransition(FINALE.start);
  });
}
function clearFinaleBoss() {
  if (finale && finale.mesh) scene.remove(finale.mesh);
}
function clearFinale() {
  clearFinaleBoss();
  finale = null;
  finaleSet = null;
}
function addFinale() {
  const wallC = 0x80706a;
  floorPatch("plankDark", 50, 14, 13, 5, 1.0, 0.006);
  addBox(13.2, 0.2, 5.2, 56.5, 3.1, 16.5, 0x4a4a52); // ceiling
  addBox(13.4, 3, 0.2, 56.5, 1.5, 13.9, wallC); // walls
  addBox(13.4, 3, 0.2, 56.5, 1.5, 19.1, wallC);
  addBox(0.2, 3, 5.4, 49.9, 1.5, 16.5, wallC);
  addBox(0.2, 3, 5.4, 63.1, 1.5, 16.5, wallC);
  [[54.5, 15.3], [54.5, 17.7], [58.0, 16.5]].forEach(([x, z]) => { // pillars to run around
    addBox(0.7, 3, 0.7, x, 1.5, z, 0x8a7a70);
    addSolid(x, z, 0.7, 0.7);
  });
  addBox(0.24, 0.19, 5, FINALE.gateX, 2.78, 16.5, 0x505555);
  [14.1, 18.9].forEach((z) => addBox(0.21, 2.8, 0.16, FINALE.gateX, 1.4, z, 0x4a5051));
  const gate = new THREE.Group();
  for (let i = 0; i <= 17; i++) gate.add(addBox(0.07, 2.55, 0.067, FINALE.gateX, 1.29, 14.19 + i * 0.27, 0x535958));
  gate.add(addBox(0.085, 0.10, 4.75, FINALE.gateX, 1.18, 16.5, 0x434747));
  gate.position.y = finale?.gateLeft > 0 ? 0 : 2.44;
  worldGroup.add(gate);
  addBox(0.29, 0.27, 0.19, 53.6, 1.15, 15.55, 0x6b3123);
  addBox(0.20, 0.055, 0.06, 53.6, 1.26, 15.68, 0xc6a364);
  const station = new THREE.PointLight(0xeba960, 3.5, 5, 2);
  station.position.set(53.6, 1.95, 15.55);
  worldGroup.add(station);
  addBox(0.05, 2.3, 1.1, 50.04, 1.15, 16.5, state.flags.finaleOutcome === "kill" ? 0xc8d4c0 : 0x2a2c2e);
  const el = new THREE.PointLight(0xbfd8ff, 1.2, 6, 2);
  el.position.set(50.8, 2.2, 16.5);
  worldGroup.add(el);
  // a table, a lamp, a note
  addBox(1.2, 0.7, 0.8, FINALE.lamp.x, 0.35, FINALE.lamp.z, 0x3a2a1c);
  addSolid(FINALE.lamp.x, FINALE.lamp.z, 1.2, 0.8);
  addBox(0.12, 0.3, 0.12, FINALE.lamp.x + 0.3, 0.85, FINALE.lamp.z - 0.1, 0x6a6a5a);
  addBox(0.2, 0.012, 0.28, FINALE.lamp.x - 0.2, 0.71, FINALE.lamp.z + 0.05, 0xd6cfb6);
  addBox(0.3, 0.4, 0.03, FINALE.lamp.x, 1.1, FINALE.lamp.z - 0.35, 0x2a2018); // a framed photograph
  const lamp = new THREE.PointLight(0xffd4a1, 12, 8, 2);
  lamp.position.set(60.0, 2.25, 16.13);
  worldGroup.add(lamp);
  const emergency = new THREE.PointLight(0xc52421, 0.1, 10, 2);
  emergency.position.set(56.2, 2.6, 16.3);
  worldGroup.add(emergency);
  addBox(0.72, 0.08, 0.16, 57.0, 2.94, 17.8, 0x6c6757);
  const aisleLight = new THREE.PointLight(0xd8c5a5, 8, 7, 2);
  aisleLight.position.set(57.0, 2.72, 17.8);
  worldGroup.add(aisleLight);
  const phone = HOTSPOTS.find(h => h.finalePhone);
  addBox(0.39, 0.49, 0.18, phone.x, 1.22, 18.93, 0x9c3928);
  addBox(0.12, 0.35, 0.13, phone.x - 0.105, 1.22, 18.81, 0x1d1b19);
  addBox(0.085, 0.025, 0.025, phone.x + 0.08, 1.34, 18.82, 0xf2b67a);
  const phoneLight = new THREE.PointLight(0xffcf89, 2.1, 3, 2);
  phoneLight.position.set(phone.x, 1.8, 18.62);
  worldGroup.add(phoneLight);
  if (!state.inventory.axe) {
    const axe = HOTSPOTS.find(h => h.finaleAxe);
    addBox(0.50, 0.58, 0.38, axe.x, 0.29, axe.y, 0x504637);
    addAxeModel(axe.x, 0.64, axe.y);
  }
  bloodSpillTexture ||= makeBloodSpill();
  const stain = new THREE.Mesh(new THREE.PlaneGeometry(1.65, 1.22),
    new THREE.MeshStandardMaterial({ map: bloodSpillTexture, transparent: true, opacity: 0, depthWrite: false }));
  stain.rotation.x = -Math.PI / 2;
  stain.visible = false;
  stain.userData.noShadow = true;
  worldGroup.add(stain);
  finaleSet = { gate, lamp, emergency, stain };
}
function pullFinalGate() {
  if (!johnFightActive()) {
    showMessage("The gate can buy me time during the chase.");
    return;
  }
  if (finale.gateLeft > 0 || finale.gateCooldown > 0) {
    showMessage("The gate is resetting.");
    return;
  }
  if (finale.x < FINALE.gateX + 0.36 || yawObject.position.x >= FINALE.gateX - 0.32) {
    showMessage("Get back across the gate while he's on the far side.");
    return;
  }
  finale.gateLeft = 4.5;
  finale.gateCooldown = 7;
  finale.path = null;
  playBang();
  say("The gate won't hold. Get ready.", 2000);
}

function johnFightActive() {
  return state.flags.finale && ["chase", "windup", "lunge", "recover", "stagger"].includes(finale?.mode);
}

function facesJohn(range) {
  if (!finale) return false;
  const p = yawObject.position, yaw = yawObject.rotation.y;
  const dx = finale.x - p.x, dz = finale.z - p.z, distance = Math.hypot(dx, dz);
  return distance <= range && (-Math.sin(yaw) * dx - Math.cos(yaw) * dz) > distance * 0.42 &&
    hasLineOfSight(p.x, p.z, finale.x, finale.z);
}

function strikeJohn() {
  if (!johnFightActive() || !facesJohn(2.17)) return false;
  if (finale.strikeLock > 0) return true;
  if (finale.mode !== "recover" && finale.mode !== "stagger") {
    playClick();
    showMessage("Wait for him to miss, or catch him in the beam.");
    return true;
  }
  finale.hp -= 1;
  finale.strikeLock = 0.78;
  finale.shielding = false;
  playSplat();
  joltCamera(0.34);
  if (finale.hp === 0) {
    finale.mode = "downed";
    finale.timer = 0;
    finale.gateLeft = 0;
    say("He's down. The emergency phone is beside the elevator.", 3900);
    poseJohn(finale, 0);
    saveRun();
  } else {
    finale.mode = "stagger";
    finale.timer = 0.6;
    say("He staggers.", 1100);
  }
  return true;
}

function finaleCellFree(c, r) {
  if (c < 50 || c > 62 || r < 14 || r > 18 || (finale?.gateLeft > 0 && c === Math.floor(FINALE.gateX))) return false;
  return canStand(c + 0.5, r + 0.5);
}

function chaseWithJohn(john, p, dt) {
  let tx = p.x, tz = p.z;
  if (hasLineOfSight(john.x, john.z, p.x, p.z)) {
    john.path = null;
  } else {
    john.repath -= dt;
    if (john.repath <= 0) {
      john.path = entityPath(john.x, john.z, p.x, p.z, finaleCellFree);
      john.repath = 0.22;
    }
    if (john.path?.length > 1) {
      tx = john.path[1][0] + 0.5;
      tz = john.path[1][1] + 0.5;
    }
  }
  const dx = tx - john.x, dz = tz - john.z, distance = Math.hypot(dx, dz);
  if (distance < 0.02) return;
  const step = Math.min(distance, (3.34 + (JOHN_FIGHT.hits - john.hp) * 0.10) * dt);
  john.facing = Math.atan2(dx, dz);
  entityStep(john, dx / distance * step, dz / distance * step);
}

function johnHitsPlayer(john) {
  john.attackHit = true;
  john.playerHits += 1;
  joltCamera(0.9);
  playBang();
  if (john.playerHits >= JOHN_FIGHT.playerHits) {
    clearFinaleBoss();
    finale = newFinalEncounter();
    stamina = Math.max(stamina, 0.75);
    exhausted = false;
    clearMenuMovement();
    state.swing = null;
    say("The lift. I can still get back up.", 1900);
    startTransition(FINALE.start);
    return;
  }
  say(john.playerHits === 1 ? "Get clear when he draws back." : "One more rush and I'm done.", 1700);
}

function updateFinale(dt) {
  if (!finale || state.phase !== "explore" || state.transition) return;
  const p = yawObject.position, john = finale;
  john.t += dt;
  john.timer = Math.max(0, john.timer - dt);
  john.gateLeft = Math.max(0, john.gateLeft - dt);
  john.gateCooldown = Math.max(0, john.gateCooldown - dt);
  if (finaleSet) {
    const blend = Math.min(1, dt * 6);
    const danger = johnFightActive();
    finaleSet.gate.position.y += ((john.gateLeft > 0 ? 0 : 2.44) - finaleSet.gate.position.y) * blend;
    finaleSet.lamp.intensity += ((danger ? 6 : 12) - finaleSet.lamp.intensity) * blend;
    finaleSet.emergency.intensity += ((danger ? 7.5 : 0.1) - finaleSet.emergency.intensity) * blend;
  }
  if (john.mode === "lurk") {
    if (Math.hypot(p.x - FINALE.lamp.x, p.z - FINALE.lamp.z) < 4.6) {
      if (!john.mesh) {
        john.mesh = makeJohn();
        scene.add(john.mesh);
      }
      john.mesh.visible = true;
      john.facing = Math.atan2(p.x - john.x, p.z - john.z);
      john.mode = "chase";
      poseJohn(john, 0);
      say(state.flags.johnRevealed ? "He's coming again." : "John? It was you.", 2000);
      state.flags.johnRevealed = true;
      afterGameplay(() => {
        if (finale !== john || !johnFightActive()) return;
        say(state.inventory.axe ? "Dodge his rush. Swing while he's recovering." : "There's a fire axe by the elevator.", 3100);
      }, 1900);
      playSting();
    }
    return;
  }
  if (!johnFightActive()) {
    if (john.mesh) poseJohn(john, 0);
    if (john.mode === "dead" && finaleSet) {
      const stain = finaleSet.stain;
      stain.position.set(john.x + 0.35, 0.019, john.z);
      stain.material.opacity = Math.min(0.8, 0.8 * (1 - john.timer / 0.72));
      stain.visible = true;
    }
    return;
  }

  const x0 = john.x, z0 = john.z;
  const dx = p.x - john.x, dz = p.z - john.z, distance = Math.hypot(dx, dz);
  john.flashCooldown = Math.max(0, john.flashCooldown - dt);
  john.strikeLock = Math.max(0, john.strikeLock - dt);
  if ((john.mode === "windup" || john.mode === "chase") && john.flashCooldown === 0 && entityInBeam(john)) {
    john.mode = "stagger";
    john.timer = JOHN_FIGHT.lightStagger;
    john.flashCooldown = 3.5;
    john.shielding = true;
    say("The light made him flinch.", 1200);
    playHumanStep(john.x, john.z, 1.2);
  } else if (john.mode === "chase") {
    if (distance < 2.08 && hasLineOfSight(john.x, john.z, p.x, p.z)) {
      john.mode = "windup";
      john.timer = JOHN_FIGHT.windup;
      john.facing = Math.atan2(dx, dz);
      john.attackHit = false;
      playHumanStep(john.x, john.z, 1.55);
    } else chaseWithJohn(john, p, dt);
  } else if (john.mode === "windup" && john.timer === 0) {
    john.mode = "lunge";
    john.timer = JOHN_FIGHT.lunge;
    playHumanStep(john.x, john.z, 1.8);
  } else if (john.mode === "lunge") {
    const fx = Math.sin(john.facing), fz = Math.cos(john.facing);
    const travel = 5.6 * dt;
    const steps = Math.max(1, Math.ceil(travel / 0.12));
    for (let i = 0; i < steps; i++) entityStep(john, fx * travel / steps, fz * travel / steps);
    const reachX = p.x - john.x, reachZ = p.z - john.z;
    if (!john.attackHit && Math.hypot(reachX, reachZ) < 0.91 && reachX * fx + reachZ * fz > -0.28 &&
        hasLineOfSight(john.x, john.z, p.x, p.z)) johnHitsPlayer(john);
    if (finale !== john) return;
    if (john.timer === 0) {
      john.mode = "recover";
      john.timer = JOHN_FIGHT.recovery;
    }
  } else if ((john.mode === "recover" || john.mode === "stagger") && john.timer === 0) {
    john.mode = "chase";
    john.shielding = false;
    john.repath = 0;
  }

  const pace = dt > 0 ? Math.hypot(john.x - x0, john.z - z0) / dt : 0;
  poseJohn(john, pace);
  john.bootTimer = Math.max(0, john.bootTimer - dt);
  if (john.mode === "chase" && pace > 0.8 && john.bootTimer === 0) {
    john.bootTimer = 0.29;
    playHumanStep(john.x, john.z, 1.25);
  }
  const near = Math.max(0, 1 - distance / 8);
  entityTension = Math.max(entityTension, near);
  setFear(Math.max(near * 0.54, john.playerHits * 0.17));
}

function resolveFinaleChoice(outcome) {
  if (finale?.mode !== "downed" || !Object.hasOwn(FINALE_ENDINGS, outcome)) return;
  state.activeNpc = null;
  document.getElementById("dialogue-overlay").classList.add("hidden");
  state.flags.finaleOutcome = outcome;
  if (outcome === "kill") {
    finale.mode = "dead";
    finale.timer = 0.72;
    playSplat();
    setFear(0.28);
    showMessage("Take the elevator back up.");
    renderer.domElement.requestPointerLock();
    saveRun();
  } else {
    startEnding(outcome);
  }
}

function startEnding(outcome) {
  const ending = FINALE_ENDINGS[outcome];
  if (!ending || state.phase === "ending") return;
  clearRunSave();
  state.phase = "ending";
  keys.clear();
  setFear(0);
  if (document.pointerLockElement === renderer.domElement) document.exitPointerLock();
  const ov = document.getElementById("ending-overlay");
  const storyIds = ["nSep2", "nSep25", "johnJournal", "note5", "mazeNote0", "mazeNote1", "nestNote",
    "tenantStatement", "maintenanceSlip", "elevatorRecord", "storageNote"];
  const found = storyIds.filter((id) => state.inventory[id]).length;
  const lines = [...ending.lines];
  if (outcome === "police" && found >= 4) lines.push("At reception, you give them the names and the evidence you found.");
  const box = document.getElementById("ending-lines");
  box.replaceChildren();
  const title = document.getElementById("ending-title");
  title.textContent = ending.title;
  title.classList.add("hidden");
  document.getElementById("ending-stats").textContent = "";
  document.getElementById("ending-return").classList.add("hidden");
  ov.classList.remove("hidden");
  lines.forEach((text, i) => {
    setTimeout(() => {
      if (state.phase !== "ending") return;
      const line = document.createElement("p");
      line.textContent = text;
      box.appendChild(line);
    }, 600 + i * 2650);
  });
  setTimeout(() => {
    if (state.phase !== "ending") return;
    title.classList.remove("hidden");
    document.getElementById("ending-stats").textContent = "Clues found " + found + " / " + storyIds.length;
    document.getElementById("ending-return").classList.remove("hidden");
  }, 600 + lines.length * 2650);
}
const endingReturnBtn = document.getElementById("ending-return");
if (endingReturnBtn) endingReturnBtn.addEventListener("click", () => {
  document.getElementById("ending-overlay").classList.add("hidden");
  resetRun();
  state.phase = "title";
  showScreen("screen-title");
});

// ---- the face behind apartment 2's door -------------------------------------------------------------
function drawCreepyFace(c) {
  const S = (c.width = c.height = 512);
  const x = c.getContext("2d");
  x.fillStyle = "#000";
  x.fillRect(0, 0, S, S);
  // wild hair
  x.strokeStyle = "#050505";
  x.lineWidth = 3;
  for (let i = 0; i < 90; i++) {
    const a = Math.random() * 6.3;
    x.beginPath();
    x.moveTo(256 + Math.cos(a) * 150, 256 + Math.sin(a) * 190);
    x.quadraticCurveTo(256 + Math.cos(a) * 230, 256 + Math.sin(a) * 260, 256 + Math.cos(a + 0.3) * 330, 256 + Math.sin(a + 0.3) * 330);
    x.stroke();
  }
  // the head
  const g = x.createRadialGradient(256, 230, 20, 256, 256, 260);
  g.addColorStop(0, "#e9e7dc");
  g.addColorStop(0.7, "#b9b8a8");
  g.addColorStop(1, "#4a4a44");
  x.fillStyle = g;
  x.beginPath();
  x.ellipse(256, 262, 150, 205, 0, 0, 6.3);
  x.fill();
  // cracks
  x.strokeStyle = "rgba(40,30,25,0.6)";
  x.lineWidth = 1.5;
  for (let i = 0; i < 14; i++) {
    let px = 140 + Math.random() * 230, py = 80 + Math.random() * 360;
    x.beginPath();
    x.moveTo(px, py);
    for (let j = 0; j < 5; j++) { px += (Math.random() - 0.5) * 30; py += Math.random() * 25; x.lineTo(px, py); }
    x.stroke();
  }
  // sunken eye sockets, one bigger than the other
  x.fillStyle = "#000";
  x.beginPath(); x.ellipse(195, 205, 48, 62, -0.25, 0, 6.3); x.fill();
  x.beginPath(); x.ellipse(325, 195, 40, 74, 0.2, 0, 6.3); x.fill();
  x.fillStyle = "#f4f2e6";
  x.beginPath(); x.arc(198, 212, 7, 0, 6.3); x.fill();
  x.beginPath(); x.arc(322, 200, 6, 0, 6.3); x.fill();
  // nose
  x.fillStyle = "#1a1612";
  x.beginPath(); x.ellipse(250, 285, 7, 16, 0.1, 0, 6.3); x.fill();
  x.beginPath(); x.ellipse(272, 287, 6, 14, -0.1, 0, 6.3); x.fill();
  // the grin, far too wide
  x.fillStyle = "#000";
  x.beginPath();
  x.moveTo(135, 330);
  x.quadraticCurveTo(256, 520, 385, 322);
  x.quadraticCurveTo(256, 380, 135, 330);
  x.fill();
  x.fillStyle = "#e8e6d4";
  for (let i = 0; i < 17; i++) {
    const t = i / 16;
    const px = 140 + t * 240;
    const py = 332 + Math.sin(t * Math.PI) * 78 - 6;
    x.beginPath();
    x.moveTo(px - 6, py - 4); x.lineTo(px, py + 20 + Math.random() * 12); x.lineTo(px + 6, py - 4);
    x.fill();
  }
  return c;
}
function playScreamMusic() {
  if (!audioReady()) return;
  const t = audioCtx.currentTime;
  // a music box, out of tune, that slows down
  const notes = [659, 622, 659, 622, 659, 494, 587, 523, 440];
  let tt = 0;
  notes.forEach((f, i) => {
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = "sine";
    o.frequency.value = f * (1 + (Math.random() - 0.5) * 0.02);
    const st = t + tt;
    g.gain.setValueAtTime(0.0001, st);
    g.gain.linearRampToValueAtTime(0.14, st + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, st + 0.7);
    o.connect(g).connect(audioCtx.destination);
    o.start(st);
    o.stop(st + 0.75);
    tt += 0.26 + i * 0.03;
  });
  // low drone creeping in
  const d = audioCtx.createOscillator();
  const dg = audioCtx.createGain();
  d.type = "sawtooth";
  d.frequency.setValueAtTime(55, t);
  d.frequency.linearRampToValueAtTime(48, t + 2.4);
  dg.gain.setValueAtTime(0.0001, t);
  dg.gain.linearRampToValueAtTime(0.1, t + 2.3);
  dg.gain.setValueAtTime(0.0001, t + 2.4);
  d.connect(dg).connect(audioCtx.destination);
  d.start(t);
  d.stop(t + 2.5);
}
function playScreech() {
  if (!audioReady()) return;
  const t = audioCtx.currentTime + 0.0;
  [880, 1175, 1480, 1865].forEach((f, i) => {
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = "sawtooth";
    o.frequency.setValueAtTime(f, t);
    o.frequency.exponentialRampToValueAtTime(f * (i % 2 ? 1.8 : 0.5), t + 0.9);
    g.gain.setValueAtTime(0.28, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.0);
    o.connect(g).connect(audioCtx.destination);
    o.start(t);
    o.stop(t + 1.05);
  });
  const n = audioCtx.createBufferSource();
  const ng = audioCtx.createGain();
  n.buffer = noiseBuf;
  n.loop = true;
  ng.gain.setValueAtTime(0.45, t);
  ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.8);
  n.connect(ng).connect(audioCtx.destination);
  n.start(t);
  n.stop(t + 0.85);
  playBang();
}

// ---- walls and floors: wallpaper, wainscot, tile, wood, carpet, and things hanging on the walls --------------
function seededRng(seed) {
  let s = seed || 1;
  return () => ((s = (s * 16807) % 2147483647) / 2147483647);
}
function makeWallTexture(style, seed) {
  const W = 128, H = 384;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const x = c.getContext("2d");
  const r = seededRng(seed);
  const P = {
    hall: { base: "#38483f", pat: "#2e3c35", wain: "#2b1e17", rail: "#7a6642", kind: "stripe" },
    lobby: { base: "#6a5a44", pat: "#5a4c38", wain: "#3a2c20", rail: "#9a8458", kind: "stripe" },
    apt2: { base: "#6e6a3e", pat: "#5c5832", wain: null, kind: "diamond" },
    apt3: { base: "#523d50", pat: "#72506a", wain: "#2a2028", rail: "#8a6a7a", kind: "dots" },
    john: { base: "#3e1a1a", pat: "#150808", wain: "#1c0f0f", rail: "#4a2a2a", kind: "vines" },
    staff: { base: "#5c6a5e", pat: null, wain: "#38423b", rail: "#9aa49a", kind: "plain" },
  }[style];
  x.fillStyle = P.base;
  x.fillRect(0, 0, W, H);
  x.fillStyle = P.pat || P.base;
  if (P.kind === "stripe") {
    for (let i = 0; i < W; i += 16) x.fillRect(i, 0, 8, H);
  } else if (P.kind === "diamond") {
    for (let yy = 0; yy < H; yy += 32) for (let xx = 0; xx < W; xx += 32) {
      x.beginPath(); x.moveTo(xx + 16, yy + 4); x.lineTo(xx + 28, yy + 16); x.lineTo(xx + 16, yy + 28); x.lineTo(xx + 4, yy + 16); x.closePath(); x.fill();
    }
  } else if (P.kind === "dots") {
    for (let yy = 8; yy < H; yy += 24) for (let xx = (yy / 24) % 2 ? 8 : 20; xx < W; xx += 24) { x.beginPath(); x.arc(xx, yy, 4, 0, 6.3); x.fill(); x.fillRect(xx - 1, yy + 4, 2, 8); }
  } else if (P.kind === "vines") {
    x.strokeStyle = P.pat; x.lineWidth = 3;
    for (let i = 0; i < 6; i++) {
      x.beginPath();
      let px = 10 + i * 22;
      x.moveTo(px, 0);
      for (let yy = 0; yy < H; yy += 40) { px += (r() - 0.5) * 40; x.quadraticCurveTo(px + 20, yy + 20, px, yy + 40); }
      x.stroke();
    }
  }
  if (P.wain) { // wainscot: panelled wood on the lower third, a rail on top
    x.fillStyle = P.wain;
    x.fillRect(0, 252, W, H - 252);
    x.strokeStyle = "rgba(0,0,0,0.5)"; x.lineWidth = 2;
    x.strokeRect(10, 266, W - 20, 90);
    x.fillStyle = P.rail;
    x.fillRect(0, 248, W, 6);
  }
  x.fillStyle = "#120d0a"; // baseboard
  x.fillRect(0, H - 14, W, 14);
  // age: water stains, mold, peeling
  for (let i = 0; i < 6; i++) {
    const sx = r() * W, sw = 6 + r() * 18, sy = r() * 60, sh = 80 + r() * 160;
    const g = x.createLinearGradient(0, sy, 0, sy + sh);
    g.addColorStop(0, "rgba(25,18,8,0.4)"); g.addColorStop(1, "rgba(25,18,8,0)");
    x.fillStyle = g; x.fillRect(sx, sy, sw, sh);
  }
  for (let i = 0; i < 5; i++) { x.fillStyle = `rgba(20,45,25,${0.2 + r() * 0.2})`; x.beginPath(); x.arc(r() * W, H - 30 - r() * 40, 8 + r() * 14, 0, 6.3); x.fill(); }
  for (let i = 0; i < 2; i++) { const px = r() * 90, py = 20 + r() * 150; x.fillStyle = "rgba(190,175,140,0.35)"; x.fillRect(px, py, 18, 34); x.fillStyle = "rgba(0,0,0,0.35)"; x.fillRect(px + 16, py + 4, 3, 32); }
  const top = x.createLinearGradient(0, 0, 0, 50);
  top.addColorStop(0, "rgba(0,0,0,0.65)"); top.addColorStop(1, "rgba(0,0,0,0)");
  x.fillStyle = top; x.fillRect(0, 0, W, 50);
  if (style === "john") { // scratches
    x.strokeStyle = "rgba(120,20,20,0.6)"; x.lineWidth = 1.5;
    for (let i = 0; i < 4; i++) { const sx = 10 + r() * 100, sy = 90 + r() * 80; for (let k = 0; k < 4; k++) { x.beginPath(); x.moveTo(sx + k * 5, sy); x.lineTo(sx + k * 5 + 6, sy + 40); x.stroke(); } }
  }
  return c;
}
// Surface detail is separate from painted color: wallpaper ink, stains and
// checker colors should not behave like deep grooves under the flashlight.
function configureSurfaceTexture(texture) {
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
  return texture;
}
function makeSurfaceDetails(kind, width, height, seed) {
  const wall = kind.startsWith("wall:");
  const fabric = kind === "carpet" || kind === "runner";
  const panel = wall && kind !== "wall:apt2";
  // Local seeded noise makes the surface pixels repeatable across builds.
  const random = seededRng(seed);
  const makeCanvas = () => {
    const c = document.createElement("canvas");
    c.width = width; c.height = height;
    return c;
  };
  const heightCanvas = makeCanvas(), roughCanvas = makeCanvas();
  const hx = heightCanvas.getContext("2d"), rx = roughCanvas.getContext("2d");
  const heights = hx.createImageData(width, height);
  const roughness = rx.createImageData(width, height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const noise = random() - 0.5;
    let h = 160 + noise * 6, rough = 228 + noise * 8;
    if (wall) {
      // Match the existing wainscot, rail and baseboard in makeWallTexture.
      // Painted stripes, flowers, peeling artwork and stains stay in color only.
      if (panel && y >= 252) {
        rough = 216 + noise * 8;
        const inPanel = x >= 10 && x < width - 10 && y >= 266 && y < 356;
        if (inPanel) h -= 16;
      }
      if (panel && y >= 248 && y < 254) h += 24;
      if (y >= height - 14) { h += 20; rough = 218 + noise * 8; }
    } else if (kind === "tile") {
      // All checker tiles are equally high, regardless of their paint color.
      const grout = x % 64 < 1 || x % 64 >= 63 || y % 64 < 1 || y % 64 >= 63;
      h = (grout ? 104 : 168) + noise * 4;
      rough = (grout ? 244 : 184) + noise * 8;
    } else if (fabric) {
      h = 156 + (((x + y) % 2) ? 6 : -6) + noise * 10;
      rough = 242 + noise * 8;
    } else {
      // Shallow lengthwise grain and the seven board rows in makeFloorTexture.
      const joint = y % (height / 7) < 2;
      h = (joint ? 120 : 164) + Math.sin(y * 2.1 + Math.sin(x * 0.06)) * 4 + noise * 4;
      rough = (joint ? 236 : 196) + noise * 10;
    }
    const i = (y * width + x) * 4;
    heights.data[i] = heights.data[i + 1] = heights.data[i + 2] = h;
    roughness.data[i] = roughness.data[i + 1] = roughness.data[i + 2] = rough;
    heights.data[i + 3] = roughness.data[i + 3] = 255;
  }
  hx.putImageData(heights, 0, 0); rx.putImageData(roughness, 0, 0);
  const dataTexture = (c) => {
    const texture = configureSurfaceTexture(new THREE.CanvasTexture(c));
    texture.colorSpace = THREE.NoColorSpace; // numeric height/roughness, not color
    return texture;
  };
  return { bumpMap: dataTexture(heightCanvas), roughnessMap: dataTexture(roughCanvas) };
}
let wallMatCache = null;
function getWallMats() {
  if (wallMatCache) return wallMatCache;
  const mk = (style, seed) => {
    const color = makeWallTexture(style, seed);
    const t = configureSurfaceTexture(new THREE.CanvasTexture(color));
    const detail = makeSurfaceDetails("wall:" + style, color.width, color.height, seed);
    const material = new THREE.MeshStandardMaterial({ map: t, ...detail, bumpScale: 0.02, roughness: 1 });
    material.userData.wallStyle = style;
    material.userData.wallSeed = seed;
    material.userData.wallVariation = 0;
    return material;
  };
  wallMatCache = { f2a: mk("apt2", 71), f2b: mk("apt3", 73), f2c: mk("hall", 75), f2d: mk("john", 77), hall: mk("hall", 11), lobby: mk("lobby", 23), apt2: mk("apt2", 37), apt3: mk("apt3", 41), john: mk("john", 53), staff: mk("staff", 61) };
  return wallMatCache;
}
function aptStyleOfCol(col) {
  const W = getWallMats();
  if (col >= 5 && col <= 7) return W.apt2;
  if (col >= 9 && col <= 11) return W.apt3;
  if (col >= 13 && col <= 15) return W.john;
  return null;
}
// materials for the six faces of one wall block (+x, -x, +y, -y, +z south, -z north)
function baseWallMatsFor(col, row) {
  if (col >= 46 && col <= 69 && row >= 0 && row <= 12) return getBasementArt().walls[(col * 17 + row * 31) % 3];
  const W = getWallMats();
  if (col >= 21 && col < 46) {
    // second floor: each room has its own wall colour; the corridor is plain
    const room = (c, side) => F2_ROOMS.find((r) => r.side === side && c >= r.c0 && c < r.c0 + r.w);
    const m = (r) => (r ? W[r.wall] : W.hall);
    const h = W.hall;
    if (row === 0) return [h, h, h, h, m(room(col, "N")), h];
    if (row === 12) return [h, h, h, h, h, m(room(col, "S"))];
    if (row >= 1 && row <= 3) return [m(room(col + 1, "N")), m(room(col - 1, "N")), h, h, h, h];
    if (row === 4) return [h, h, h, h, h, m(room(col, "N"))];
    if (row === 8) return [h, h, h, h, m(room(col, "S")), h];
    if (row >= 9 && row <= 11) return [m(room(col + 1, "S")), m(room(col - 1, "S")), h, h, h, h];
    return h;
  }
  if (row === -1) return aptStyleOfCol(col) || W.hall;
  if (row <= 3) return [aptStyleOfCol(col + 1) || W.hall, aptStyleOfCol(col - 1) || W.hall, W.hall, W.hall, W.hall, W.hall];
  if (row === 4) return [W.hall, W.hall, W.hall, W.hall, W.hall, aptStyleOfCol(col) || W.hall];
  if (row <= 6) return col <= 4 ? W.staff : col === 5 ? [W.hall, W.staff, W.hall, W.hall, W.hall, W.hall] : W.hall;
  if (row === 7) return [W.hall, W.hall, W.hall, W.hall, W.hall, col <= 5 ? W.staff : W.hall];
  if (row === 8) return W.hall;
  if (row === 9) return [W.hall, W.hall, W.hall, W.hall, W.lobby, W.hall]; // the lobby wall: hallway on the north face
  if (row <= 12) return W.lobby;
  return W.hall;
}

// Stable wall-wear variants keep room palettes and panel/rail geometry intact.
// Share the original height/roughness maps: stains and peeling are color only.
const wallVariantCache = new WeakMap();
function wallMatsFor(col, row) {
  const base = baseWallMatsFor(col, row);
  const vary = (material, face) => {
    const style = material.userData.wallStyle;
    if (!style) return material;
    const hash = (Math.imul(col, 73856093) ^ Math.imul(row, 19349663) ^ Math.imul(face + 1, 83492791)) >>> 0;
    const index = hash % 3;
    if (index === 0) return material;
    let variants = wallVariantCache.get(material);
    if (!variants) { variants = [material]; wallVariantCache.set(material, variants); }
    if (!variants[index]) {
      const variant = material.clone();
      const color = makeWallTexture(style, material.userData.wallSeed + index * 1019);
      lockTextureVariantEdges(color, material.map.image);
      variant.map = configureSurfaceTexture(new THREE.CanvasTexture(color));
      variant.userData.wallVariation = index;
      variants[index] = variant;
    }
    return variants[index];
  };
  return Array.isArray(base) ? base.map(vary) : vary(base, 0);
}

function makeFloorTexture(kind, seed) {
  const S = 256;
  const c = document.createElement("canvas");
  c.width = c.height = S;
  const x = c.getContext("2d");
  const r = seededRng(seed);
  if (kind === "tile") { // black and cream checker, cracked and filthy
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) {
      const dark = (i + j) % 2 === 0;
      const v = dark ? 30 + r() * 12 : 138 + r() * 22;
      x.fillStyle = `rgb(${v},${v - 3},${v - 12})`;
      x.fillRect(i * 64, j * 64, 64, 64);
    }
    x.strokeStyle = "#16130f"; x.lineWidth = 2;
    for (let i = 0; i <= 4; i++) { x.beginPath(); x.moveTo(i * 64, 0); x.lineTo(i * 64, S); x.moveTo(0, i * 64); x.lineTo(S, i * 64); x.stroke(); }
    x.strokeStyle = "rgba(20,15,10,0.7)"; x.lineWidth = 1;
    for (let i = 0; i < 4; i++) { let px = r() * S, py = r() * S; x.beginPath(); x.moveTo(px, py); for (let k = 0; k < 5; k++) { px += (r() - 0.5) * 30; py += r() * 22; x.lineTo(px, py); } x.stroke(); }
  } else if (kind === "carpet") { // teal-grey carpet with a faint pattern
    x.fillStyle = "#3b5254"; x.fillRect(0, 0, S, S);
    x.fillStyle = "rgba(255,255,255,0.05)";
    for (let i = 0; i < S; i += 32) for (let j = 0; j < S; j += 32) { x.fillRect(i + 12, j, 8, 32); x.fillRect(i, j + 12, 32, 8); }
    for (let i = 0; i < 3000; i++) { const v = 40 + r() * 50; x.fillStyle = `rgba(${v},${v + 14},${v + 14},0.35)`; x.fillRect(r() * S, r() * S, 2, 2); }
  } else if (kind === "runner") { // red hall runner with a gold border
    x.fillStyle = "#5a1a1c"; x.fillRect(0, 0, S, S);
    x.fillStyle = "#8a6a2a"; x.fillRect(0, 10, S, 6); x.fillRect(0, S - 16, S, 6);
    x.fillStyle = "#7a2a2a";
    for (let i = 0; i < S; i += 64) { x.beginPath(); x.moveTo(i + 32, 60); x.lineTo(i + 56, 128); x.lineTo(i + 32, 196); x.lineTo(i + 8, 128); x.closePath(); x.fill(); }
    for (let i = 0; i < 2500; i++) { x.fillStyle = `rgba(0,0,0,${r() * 0.25})`; x.fillRect(r() * S, r() * S, 2, 2); }
  } else { // wood planks
    const dark = kind === "plankDark";
    const rows = 7, h = S / rows;
    for (let j = 0; j < rows; j++) {
      let px = -r() * 120;
      while (px < S) {
        const len = 110 + r() * 90;
        const v = (dark ? 36 : 76) + r() * 26;
        x.fillStyle = `rgb(${v + 16},${v + 4},${v - 10})`;
        x.fillRect(px, j * h, len, h);
        x.strokeStyle = "rgba(0,0,0,0.3)"; x.lineWidth = 1;
        for (let g = 0; g < 4; g++) { x.beginPath(); x.moveTo(px, j * h + r() * h); x.lineTo(px + len, j * h + r() * h); x.stroke(); }
        x.fillStyle = "#0e0a07"; x.fillRect(px, j * h, 2, h);
        px += len;
      }
      x.fillStyle = "#0e0a07"; x.fillRect(0, j * h, S, 2);
    }
    for (let i = 0; i < 4; i++) { x.fillStyle = "rgba(10,8,4,0.3)"; x.beginPath(); x.ellipse(r() * S, r() * S, 12 + r() * 24, 6 + r() * 12, r() * 3, 0, 6.3); x.fill(); }
  }
  return c;
}
// Four seeded floor tiles form a larger repeat without enlarging the boards,
// checker tiles or runner motifs. Lock their edge pixels to the original tile.
function lockTextureVariantEdges(canvas, reference) {
  const ctx = canvas.getContext("2d"), w = canvas.width, h = canvas.height;
  const image = ctx.getImageData(0, 0, w, h);
  const base = reference.getContext("2d").getImageData(0, 0, w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const distance = Math.min(x, y, w - 1 - x, h - 1 - y);
    if (distance >= 8) continue;
    const t = distance / 8, weight = t * t * (3 - 2 * t), i = (y * w + x) * 4;
    for (let channel = 0; channel < 4; channel++) image.data[i + channel] = base.data[i + channel] * (1 - weight) + image.data[i + channel] * weight;
  }
  ctx.putImageData(image, 0, 0);
}
function makeFloorAtlas(kind) {
  const size = 256, seed = kind.length * 13;
  const original = { map: makeFloorTexture(kind, seed), ...makeSurfaceDetails(kind, size, size, seed) };
  const names = ["map", "bumpMap", "roughnessMap"], canvases = {};
  names.forEach((name) => { const c = document.createElement("canvas"); c.width = c.height = size * 2; canvases[name] = c; });
  for (let index = 0; index < 4; index++) {
    const tileSeed = seed + index * 1019;
    const tile = index === 0 ? original : { map: makeFloorTexture(kind, tileSeed), ...makeSurfaceDetails(kind, size, size, tileSeed) };
    names.forEach((name) => {
      const image = name === "map" ? tile[name] : tile[name].image;
      const reference = name === "map" ? original[name] : original[name].image;
      if (index !== 0) lockTextureVariantEdges(image, reference);
      const pixels = image.getContext("2d").getImageData(0, 0, size, size);
      canvases[name].getContext("2d").putImageData(pixels, (index % 2) * size, Math.floor(index / 2) * size);
    });
    // These intermediate detail textures are never uploaded to the renderer.
    if (index !== 0) { tile.bumpMap.dispose(); tile.roughnessMap.dispose(); }
  }
  original.bumpMap.dispose(); original.roughnessMap.dispose();
  const maps = {};
  names.forEach((name) => {
    const texture = configureSurfaceTexture(new THREE.CanvasTexture(canvases[name]));
    if (name !== "map") texture.colorSpace = THREE.NoColorSpace;
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    maps[name] = texture;
  });
  return maps;
}
const floorTexCache = {};
function floorPatch(kind, x0, z0, w, d, tile, y) {
  if (!floorTexCache[kind]) {
    floorTexCache[kind] = makeFloorAtlas(kind);
  }
  const offset = (Math.imul(Math.round(x0 * 100), 31) ^ Math.imul(Math.round(z0 * 100), 17)) >>> 0;
  const maps = {};
  Object.entries(floorTexCache[kind]).forEach(([name, texture]) => {
    maps[name] = texture.clone();
    maps[name].repeat.set(w / (tile * 2), d / (tile * 2));
    maps[name].offset.set((offset & 1) * 0.5, ((offset >>> 1) & 1) * 0.5);
    maps[name].needsUpdate = true;
  });
  const bumpScale = kind === "tile" ? 0.012 : kind === "carpet" || kind === "runner" ? 0.004 : 0.008;
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshStandardMaterial({ ...maps, bumpScale, roughness: 1 }));
  m.material.userData.floorKind = kind;
  m.material.userData.floorTileSize = tile;
  m.rotation.x = -Math.PI / 2;
  m.position.set(x0 + w / 2, y || 0.004, z0 + d / 2);
  worldGroup.add(m);
}

// ---- original paintings inspired by the reference pictures (nothing here is a copy of them) ----
const NEWART = (() => {
  const mk = (W, H, f) => () => {
    const c = document.createElement("canvas");
    c.width = W; c.height = H;
    const x = c.getContext("2d");
    f(x, W, H);
    return c;
  };
  const ell = (x, cx, cy, rx, ry, col, rot) => { x.fillStyle = col; x.beginPath(); x.ellipse(cx, cy, rx, ry, rot || 0, 0, 6.3); x.fill(); };
  const vig = (x, W, H, a) => { const g = x.createRadialGradient(W / 2, H / 2, H * 0.25, W / 2, H / 2, H * 0.8); g.addColorStop(0, "rgba(0,0,0,0)"); g.addColorStop(1, `rgba(0,0,0,${a})`); x.fillStyle = g; x.fillRect(0, 0, W, H); };
  const rng = (s) => () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  const cracks = (x, r, cx, cy, n, col) => { x.strokeStyle = col; x.lineWidth = 1.3; for (let i = 0; i < n; i++) { let px = cx + (r() - 0.5) * 80, py = cy + (r() - 0.5) * 120; x.beginPath(); x.moveTo(px, py); for (let k = 0; k < 4; k++) { px += (r() - 0.5) * 22; py += r() * 18; x.lineTo(px, py); } x.stroke(); } };
  const drips = (x, r, xs, y0, col) => { x.strokeStyle = col; x.lineCap = "round"; xs.forEach((px) => { x.lineWidth = 2 + r() * 3; x.beginPath(); x.moveTo(px, y0); x.lineTo(px + (r() - 0.5) * 6, y0 + 25 + r() * 50); x.stroke(); }); };
  const glow = (x, cx, cy, rad, col) => { const g = x.createRadialGradient(cx, cy, 2, cx, cy, rad); g.addColorStop(0, col); g.addColorStop(1, "rgba(0,0,0,0)"); x.fillStyle = g; x.fillRect(cx - rad, cy - rad, rad * 2, rad * 2); };
  return {
    // a cracked mask-face in the dark, lit from below by one candle
    maskA: mk(256, 320, (x, W, H) => {
      const r = rng(3); x.fillStyle = "#050505"; x.fillRect(0, 0, W, H);
      x.fillStyle = "#6a6a66"; x.beginPath(); x.moveTo(30, H); x.lineTo(70, 215); x.lineTo(186, 215); x.lineTo(226, H); x.fill();
      x.fillStyle = "#0e0e0e"; x.beginPath(); x.moveTo(104, 215); x.lineTo(152, 215); x.lineTo(128, 300); x.fill();
      ell(x, 128, 130, 62, 84, "#9a968a");
      cracks(x, r, 128, 120, 14, "rgba(20,16,12,0.7)");
      ell(x, 98, 108, 22, 30, "#060606"); ell(x, 160, 108, 22, 30, "#060606");
      drips(x, r, [92, 100, 156, 164], 128, "#0a0808");
      ell(x, 128, 150, 9, 13, "#2a2622");
      x.strokeStyle = "#0a0808"; x.lineWidth = 4; x.beginPath(); x.moveTo(94, 190); x.quadraticCurveTo(128, 208, 162, 188); x.stroke();
      drips(x, r, [110, 128, 146], 196, "#0a0808");
      glow(x, 128, 298, 150, "rgba(255,190,90,0.55)");
      ell(x, 128, 296, 5, 11, "#fff2c0");
      vig(x, W, H, 0.7);
    }),
    // a hatted figure, one eye pit and a long stitched smile, in blue moonlight
    maskB: mk(256, 320, (x, W, H) => {
      const r = rng(5); const g = x.createLinearGradient(0, 0, 0, H); g.addColorStop(0, "#10182a"); g.addColorStop(1, "#05070c"); x.fillStyle = g; x.fillRect(0, 0, W, H);
      x.fillStyle = "#07080c"; x.fillRect(40, 232, 176, 100); x.fillStyle = "#b8bcc0"; x.fillRect(110, 232, 36, 40);
      x.fillStyle = "#0a0a0e"; x.fillRect(70, 40, 116, 70); x.fillRect(46, 104, 164, 14);
      ell(x, 128, 160, 52, 66, "#a8aeb0");
      cracks(x, r, 128, 150, 9, "rgba(10,12,16,0.6)");
      ell(x, 106, 150, 14, 18, "#050608"); ell(x, 152, 150, 5, 5, "#e8ecef");
      x.strokeStyle = "#050608"; x.lineWidth = 3; x.beginPath(); x.moveTo(78, 186); x.quadraticCurveTo(128, 232, 180, 184); x.stroke();
      for (let i = 0; i < 12; i++) { const px = 84 + i * 8; x.beginPath(); x.moveTo(px, 186 + Math.sin(i / 11 * 3.1) * 28 - 6); x.lineTo(px, 186 + Math.sin(i / 11 * 3.1) * 28 + 8); x.stroke(); }
      vig(x, W, H, 0.65);
    }),
    // a flat-headed stitched fellow with bolts, standing in a purple room
    stitched: mk(256, 320, (x, W, H) => {
      const g = x.createLinearGradient(0, 0, 0, H); g.addColorStop(0, "#1c0a3a"); g.addColorStop(0.6, "#4a1a7a"); g.addColorStop(1, "#b030d8"); x.fillStyle = g; x.fillRect(0, 0, W, H);
      x.fillStyle = "rgba(20,0,30,0.4)"; x.beginPath(); x.ellipse(128, 296, 50, 8, 0, 0, 6.3); x.fill();
      x.fillStyle = "#1a1418"; x.fillRect(114, 190, 8, 96); x.fillRect(136, 190, 8, 96); x.fillStyle = "#3a2418"; x.fillRect(108, 284, 18, 12); x.fillRect(134, 284, 18, 12);
      x.fillStyle = "#5a3a2a"; x.beginPath(); x.moveTo(82, 150); x.lineTo(176, 150); x.lineTo(170, 205); x.lineTo(88, 205); x.fill();
      x.fillStyle = "#a89ab0"; x.fillRect(100, 160, 56, 40);
      x.fillStyle = "#6a9a3a"; x.fillRect(64, 160, 8, 62); x.fillRect(184, 160, 8, 62);
      x.fillStyle = "#5a8a32"; x.beginPath(); x.moveTo(94, 40); x.lineTo(162, 40); x.lineTo(170, 150); x.quadraticCurveTo(128, 170, 86, 150); x.fill();
      x.fillStyle = "#8a8a94"; x.fillRect(74, 92, 14, 10); x.fillRect(168, 92, 14, 10);
      ell(x, 112, 90, 9, 8, "#f0d8d8"); ell(x, 146, 90, 9, 8, "#f0d8d8"); ell(x, 114, 91, 3, 3, "#201018"); ell(x, 144, 91, 3, 3, "#201018");
      x.strokeStyle = "#2a4a18"; x.lineWidth = 4; x.beginPath(); x.moveTo(112, 80); x.lineTo(124, 76); x.moveTo(146, 80); x.lineTo(134, 76); x.stroke();
      x.lineWidth = 3; x.beginPath(); x.moveTo(110, 130); x.quadraticCurveTo(128, 120, 148, 130); x.stroke();
    }),
    // the same sort of face, but the eyes have been crossed out and the mouth sewn shut
    stitchedB: mk(256, 320, (x, W, H) => {
      const r = rng(9); x.fillStyle = "#08040c"; x.fillRect(0, 0, W, H);
      x.fillStyle = "#4e7430"; x.beginPath(); x.moveTo(60, 50); x.lineTo(196, 50); x.lineTo(204, 250); x.quadraticCurveTo(128, 300, 52, 250); x.fill();
      x.fillStyle = "#7a7a84"; x.fillRect(32, 130, 28, 16); x.fillRect(196, 130, 28, 16);
      ell(x, 98, 120, 18, 14, "#e8d0d0"); ell(x, 160, 120, 18, 14, "#e8d0d0");
      x.strokeStyle = "#8a0e0e"; x.lineWidth = 6; [[98, 120], [160, 120]].forEach(([px, py]) => { x.beginPath(); x.moveTo(px - 20, py - 18); x.lineTo(px + 20, py + 18); x.moveTo(px + 20, py - 18); x.lineTo(px - 20, py + 18); x.stroke(); });
      x.strokeStyle = "#101010"; x.lineWidth = 3; x.beginPath(); x.moveTo(84, 200); x.quadraticCurveTo(128, 190, 176, 200); x.stroke();
      for (let i = 0; i < 9; i++) { x.beginPath(); x.moveTo(88 + i * 10, 190); x.lineTo(90 + i * 10, 212); x.stroke(); }
      cracks(x, r, 128, 160, 6, "rgba(10,20,5,0.6)"); vig(x, W, H, 0.7);
    }),
    // a skull with bulging eyes and blood running down, red glow behind it
    skull: mk(256, 320, (x, W, H) => {
      const r = rng(11); const g = x.createRadialGradient(128, 160, 20, 128, 160, 220); g.addColorStop(0, "#7a0a0a"); g.addColorStop(1, "#080000"); x.fillStyle = g; x.fillRect(0, 0, W, H);
      ell(x, 128, 120, 88, 96, "#d8cfae"); x.fillStyle = "#d8cfae"; x.fillRect(70, 150, 116, 90);
      ell(x, 92, 140, 30, 26, "#2a1a14"); ell(x, 164, 140, 30, 26, "#2a1a14");
      ell(x, 92, 138, 22, 22, "#f4f0e8"); ell(x, 164, 138, 22, 22, "#f4f0e8"); ell(x, 94, 140, 10, 10, "#40403a"); ell(x, 162, 140, 10, 10, "#40403a");
      ell(x, 128, 185, 10, 18, "#3a2218");
      x.fillStyle = "#f0ead4"; for (let i = 0; i < 8; i++) x.fillRect(86 + i * 12, 224, 10, 16);
      for (let i = 0; i < 8; i++) x.fillRect(86 + i * 12, 242, 10, 14);
      x.strokeStyle = "#7a0606"; x.lineCap = "round";
      [[100, 40, 70], [150, 30, 140], [126, 50, 100], [80, 150, 90], [176, 150, 80]].forEach(([px, py, len]) => { x.lineWidth = 4 + r() * 3; x.beginPath(); x.moveTo(px, py); x.lineTo(px + (r() - 0.5) * 14, py + len); x.stroke(); });
      vig(x, W, H, 0.55);
    }),
    // a skull wearing a crown of dead flowers, on old paper
    skullB: mk(256, 320, (x, W, H) => {
      const r = rng(13); x.fillStyle = "#cfc2a0"; x.fillRect(0, 0, W, H); for (let i = 0; i < 30; i++) ell(x, r() * W, r() * H, 20 + r() * 30, 14, `rgba(120,90,50,${0.05 + r() * 0.08})`);
      ell(x, 128, 170, 66, 72, "#e8e0c8"); x.fillStyle = "#e8e0c8"; x.fillRect(84, 200, 88, 60);
      ell(x, 104, 176, 18, 20, "#1a1410"); ell(x, 152, 176, 18, 20, "#1a1410"); ell(x, 128, 210, 6, 11, "#3a2e22");
      x.fillStyle = "#2a2018"; for (let i = 0; i < 7; i++) x.fillRect(96 + i * 10, 244, 7, 14);
      for (let i = 0; i < 11; i++) { const a = 3.3 + i * 0.28; const px = 128 + Math.cos(a) * 62, py = 150 + Math.sin(a) * 58; ell(x, px, py, 11, 11, ["#6a4a3a", "#8a7a6a", "#5a2a2a", "#7a7a52"][i % 4]); ell(x, px, py, 4, 4, "#2a1a10"); }
      vig(x, W, H, 0.35);
    }),
    // an ink-drawn pale head: ringed eyes, a huge black grin full of fine teeth
    grin: mk(256, 320, (x, W, H) => {
      const r = rng(17); x.fillStyle = "#6a6a68"; x.fillRect(0, 0, W, H); x.fillStyle = "#4a4a48"; x.fillRect(0, 230, W, 90);
      x.strokeStyle = "#101010"; x.lineWidth = 1.4; for (let i = 0; i < 70; i++) { const a = r() * 6.3; x.beginPath(); x.moveTo(128 + Math.cos(a) * 80, 120 + Math.sin(a) * 90); x.quadraticCurveTo(128 + Math.cos(a) * 110, 120 + Math.sin(a) * 140, 128 + Math.cos(a + 0.2) * 120, 120 + Math.sin(a + 0.2) * 150); x.stroke(); }
      x.fillStyle = "#101010"; x.fillRect(122, 200, 12, 130);
      ell(x, 128, 120, 84, 96, "#c8c8c0"); x.fillStyle = "rgba(0,0,0,0.12)"; x.beginPath(); x.ellipse(110, 110, 30, 70, 0.2, 0, 6.3); x.fill();
      [[88, 100], [168, 100]].forEach(([px, py]) => { ell(x, px, py, 28, 28, "#101010"); ell(x, px, py, 22, 22, "#f2f2ec"); ell(x, px, py + 2, 4, 4, "#101010"); });
      ell(x, 128, 132, 6, 12, "#7a7a74");
      x.fillStyle = "#050505"; x.beginPath(); x.moveTo(60, 160); x.quadraticCurveTo(128, 300, 196, 158); x.quadraticCurveTo(128, 190, 60, 160); x.fill();
      x.strokeStyle = "#6a6a64"; x.lineWidth = 1; for (let i = 0; i < 30; i++) { const px = 74 + i * 3.8; x.beginPath(); x.moveTo(px, 185 + Math.sin(i / 29 * 3.1) * 22); x.lineTo(px, 205 + Math.sin(i / 29 * 3.1) * 22); x.stroke(); }
      vig(x, W, H, 0.5);
    }),
    // a child's crayon version of it
    grinB: mk(256, 320, (x, W, H) => {
      const r = rng(19); x.fillStyle = "#ece6d0"; x.fillRect(0, 0, W, H);
      x.lineCap = "round"; x.strokeStyle = "#1a1a1a"; x.lineWidth = 6; x.beginPath(); x.arc(128, 130, 78, 0, 6.3); x.stroke();
      [[96, 110], [160, 110]].forEach(([px, py]) => { x.lineWidth = 5; x.beginPath(); x.arc(px, py, 22, 0, 6.3); x.stroke(); ell(x, px, py, 5, 5, "#1a1a1a"); });
      x.fillStyle = "#1a1a1a"; x.beginPath(); x.moveTo(70, 160); x.quadraticCurveTo(128, 250, 186, 158); x.quadraticCurveTo(128, 180, 70, 160); x.fill();
      x.strokeStyle = "#ece6d0"; x.lineWidth = 3; for (let i = 0; i < 8; i++) { x.beginPath(); x.moveTo(84 + i * 12, 170); x.lineTo(90 + i * 12, 186); x.lineTo(96 + i * 12, 170); x.stroke(); }
      x.strokeStyle = "#c82a20"; x.lineWidth = 5; x.beginPath(); x.moveTo(128, 210); x.lineTo(128, 290); x.moveTo(90, 240); x.lineTo(166, 240); x.stroke();
      x.strokeStyle = "rgba(0,0,0,0.5)"; x.lineWidth = 2; for (let i = 0; i < 14; i++) { x.beginPath(); x.moveTo(r() * W, 300 + r() * 10); x.lineTo(r() * W, 314); x.stroke(); }
    }),
    // a horned, grinning thing in a red hat and white beard, with a mouth full of needles
    krampus: mk(320, 220, (x, W, H) => {
      const r = rng(23); const g = x.createLinearGradient(0, 0, 0, H); g.addColorStop(0, "#080c14"); g.addColorStop(1, "#1a2230"); x.fillStyle = g; x.fillRect(0, 0, W, H);
      for (let i = 0; i < 9; i++) { x.fillStyle = "#04060a"; x.fillRect(r() * W, 0, 6 + r() * 10, H); }
      x.fillStyle = "#c8d0d8"; for (let i = 0; i < 70; i++) x.fillRect(r() * W, r() * H, 2, 2);
      x.fillStyle = "#a01818"; x.beginPath(); x.moveTo(40, H); x.lineTo(70, 160); x.lineTo(250, 160); x.lineTo(280, H); x.fill();
      x.fillStyle = "#c6c2b8"; x.beginPath(); x.ellipse(160, 160, 80, 26, 0, 0, 6.3); x.fill();
      x.strokeStyle = "#8a7a30"; x.lineWidth = 9; x.lineCap = "round"; x.beginPath(); x.moveTo(104, 60); x.quadraticCurveTo(70, 40, 84, 6); x.moveTo(216, 60); x.quadraticCurveTo(250, 40, 236, 6); x.stroke();
      x.fillStyle = "#b8b4aa"; x.beginPath(); x.moveTo(104, 80); x.quadraticCurveTo(160, 190, 216, 80); x.quadraticCurveTo(160, 40, 104, 80); x.fill();
      x.fillStyle = "#a01818"; x.beginPath(); x.moveTo(110, 66); x.quadraticCurveTo(160, 0, 214, 62); x.lineTo(190, 70); x.quadraticCurveTo(160, 58, 128, 72); x.fill();
      ell(x, 206, 14, 10, 10, "#e8e4dc");
      [[134, 82], [186, 82]].forEach(([px, py]) => { ell(x, px, py, 11, 11, "#f0eee8"); ell(x, px, py, 7, 7, "#d01010"); ell(x, px, py, 3, 3, "#200000"); });
      x.fillStyle = "#1a0606"; x.beginPath(); x.ellipse(160, 128, 36, 30, 0, 0, 6.3); x.fill();
      x.fillStyle = "#f0ecdc"; for (let i = 0; i < 14; i++) { const a = i / 13 * 3.14; x.fillRect(126 + i * 5, 104 + Math.sin(a) * -2, 2.2, 20); x.fillRect(126 + i * 5, 138 + Math.sin(a) * 4, 2.2, -18); }
      ell(x, 160, 140, 12, 8, "#c0506a");
      vig(x, W, H, 0.5);
    }),
    // only the red eyes and the horns, out in the trees
    krampusB: mk(320, 220, (x, W, H) => {
      const r = rng(29); x.fillStyle = "#020304"; x.fillRect(0, 0, W, H);
      x.fillStyle = "#14181e"; x.fillRect(0, 170, W, 50); x.fillStyle = "#c8d0d8"; for (let i = 0; i < 50; i++) x.fillRect(r() * W, 172 + r() * 46, 2, 1);
      x.fillStyle = "#06080a"; for (let i = 0; i < 12; i++) { const px = r() * W; x.beginPath(); x.moveTo(px, 172); x.lineTo(px + 8, 172); x.lineTo(px + 4, 40 + r() * 60); x.fill(); }
      x.strokeStyle = "#0a0a0a"; x.lineWidth = 8; x.lineCap = "round"; x.beginPath(); x.moveTo(140, 100); x.quadraticCurveTo(116, 90, 124, 50); x.moveTo(184, 100); x.quadraticCurveTo(208, 90, 200, 50); x.stroke();
      x.fillStyle = "#050606"; x.beginPath(); x.ellipse(162, 130, 38, 52, 0, 0, 6.3); x.fill();
      [[150, 112], [176, 112]].forEach(([px, py]) => { glow(x, px, py, 24, "rgba(255,20,10,0.5)"); ell(x, px, py, 5, 5, "#ff3020"); });
      vig(x, W, H, 0.6);
    }),
    flowers: mk(256, 320, (x, W, H) => {
      const r = rng(31); x.fillStyle = "#b89a5a"; x.fillRect(0, 0, W, H); x.fillStyle = "#6a4a3a"; x.fillRect(0, 240, W, 80);
      x.fillStyle = "#3a5a6a"; x.beginPath(); x.moveTo(92, 250); x.lineTo(164, 250); x.lineTo(150, 170); x.lineTo(106, 170); x.fill();
      x.strokeStyle = "#4a5a28"; x.lineWidth = 3;
      [[0.2, "#a8402a"], [0.4, "#7a2a6a"], [0.55, "#c89a2a"], [0.75, "#4a1a1a"], [0.9, "#8a8a7a"]].forEach(([t, col], i) => { const fx = 60 + t * 140, fy = 50 + r() * 60 + i * 8; x.beginPath(); x.moveTo(128, 172); x.quadraticCurveTo(128, 120, fx, fy); x.stroke(); ell(x, fx, fy, 15, 13, col); ell(x, fx, fy, 5, 5, "#201008"); });
      for (let i = 0; i < 5; i++) ell(x, 60 + r() * 140, 262 + r() * 20, 5, 3, "#5a3a22");
      vig(x, W, H, 0.4);
    }),
    // a porcelain doll with one eye gone
    doll: mk(256, 320, (x, W, H) => {
      const r = rng(37); x.fillStyle = "#8a6a6a"; x.fillRect(0, 0, W, H);
      for (let i = 0; i < 24; i++) { x.strokeStyle = "#3a2418"; x.lineWidth = 4; x.beginPath(); const a = 3.3 + i * 0.14; x.moveTo(128 + Math.cos(a) * 62, 140 + Math.sin(a) * 70); x.quadraticCurveTo(128 + Math.cos(a) * 92, 160 + i * 4, 128 + Math.cos(a) * 80, 250); x.stroke(); }
      x.fillStyle = "#e8e0d0"; x.beginPath(); x.moveTo(60, H); x.lineTo(80, 250); x.lineTo(176, 250); x.lineTo(196, H); x.fill();
      ell(x, 128, 140, 56, 70, "#ecdcc8"); ell(x, 98, 170, 14, 9, "rgba(200,80,80,0.5)"); ell(x, 160, 170, 14, 9, "rgba(200,80,80,0.5)");
      ell(x, 106, 128, 15, 11, "#f8f4ec"); ell(x, 106, 128, 6, 6, "#2a4a8a"); ell(x, 152, 128, 14, 12, "#080404");
      x.strokeStyle = "#8a2a2a"; x.lineWidth = 3; x.beginPath(); x.moveTo(112, 196); x.quadraticCurveTo(128, 206, 144, 196); x.stroke();
      x.strokeStyle = "#3a2a22"; x.lineWidth = 1.4; x.beginPath(); x.moveTo(150, 70); x.lineTo(142, 110); x.lineTo(158, 150); x.lineTo(150, 190); x.stroke(); vig(x, W, H, 0.5);
    }),
    // a house standing in black water, one lit window, someone in it
    house: mk(320, 220, (x, W, H) => {
      const g = x.createLinearGradient(0, 0, 0, H); g.addColorStop(0, "#20283a"); g.addColorStop(0.55, "#58607a"); g.addColorStop(0.56, "#101418"); g.addColorStop(1, "#04060a"); x.fillStyle = g; x.fillRect(0, 0, W, H);
      x.fillStyle = "#0c0e12"; x.fillRect(110, 80, 100, 70); x.beginPath(); x.moveTo(100, 82); x.lineTo(160, 40); x.lineTo(220, 82); x.fill();
      x.fillStyle = "#e8b850"; x.fillRect(146, 98, 26, 24); x.fillStyle = "#0a0a0a"; x.fillRect(156, 106, 6, 16); ell(x, 159, 103, 4, 4, "#0a0a0a");
      x.fillStyle = "rgba(232,184,80,0.2)"; x.fillRect(146, 152, 26, 60);
      x.strokeStyle = "rgba(200,210,230,0.15)"; for (let i = 0; i < 8; i++) { x.beginPath(); x.moveTo(40 + i * 36, 160 + i % 3 * 12); x.lineTo(70 + i * 36, 160 + i % 3 * 12); x.stroke(); }
      vig(x, W, H, 0.5);
    }),
    handprints: mk(256, 320, (x, W, H) => {
      const r = rng(41); x.fillStyle = "#d8d0bc"; x.fillRect(0, 0, W, H);
      for (let i = 0; i < 16; i++) { const px = 30 + r() * 196, py = 30 + r() * 250, s = 0.7 + r() * 0.7, a = (r() - 0.5) * 0.8; x.save(); x.translate(px, py); x.rotate(a); x.scale(s, s); x.fillStyle = `rgba(${110 + r() * 40},10,10,0.85)`; x.beginPath(); x.ellipse(0, 0, 14, 17, 0, 0, 6.3); x.fill(); for (let f = 0; f < 4; f++) x.fillRect(-13 + f * 8, -34 + (f === 1 || f === 2 ? -4 : 0), 6, 22); x.fillRect(12, -10, 18, 6); x.restore(); }
      vig(x, W, H, 0.3);
    }),
    // a long corridor with something tall at the far end
    figure: mk(256, 320, (x, W, H) => {
      const g = x.createLinearGradient(0, 0, 0, H); g.addColorStop(0, "#1a1a14"); g.addColorStop(1, "#06060a"); x.fillStyle = g; x.fillRect(0, 0, W, H);
      x.fillStyle = "#2a281e"; x.beginPath(); x.moveTo(0, 0); x.lineTo(96, 110); x.lineTo(96, 210); x.lineTo(0, H); x.fill(); x.beginPath(); x.moveTo(W, 0); x.lineTo(160, 110); x.lineTo(160, 210); x.lineTo(W, H); x.fill();
      x.fillStyle = "#8a7a50"; x.fillRect(96, 110, 64, 100); glow(x, 128, 160, 90, "rgba(255,230,150,0.4)");
      x.fillStyle = "#040404"; x.fillRect(122, 120, 12, 76); ell(x, 128, 118, 7, 9, "#040404"); x.fillRect(116, 130, 4, 50); x.fillRect(136, 130, 4, 52);
      vig(x, W, H, 0.6);
    }),
    // stairs going down into nothing, a pale hand on the rail
    stairs: mk(256, 320, (x, W, H) => {
      x.fillStyle = "#06060a"; x.fillRect(0, 0, W, H);
      for (let i = 0; i < 9; i++) { const y = 60 + i * 28, w = 200 - i * 18; x.fillStyle = `rgb(${70 - i * 6},${58 - i * 5},${44 - i * 4})`; x.fillRect(128 - w / 2, y, w, 24); x.fillStyle = "rgba(0,0,0,0.5)"; x.fillRect(128 - w / 2, y + 24, w, 4); }
      x.fillStyle = "#050507"; x.fillRect(0, 200, W, 120);
      x.strokeStyle = "#2a2018"; x.lineWidth = 6; x.beginPath(); x.moveTo(24, 80); x.lineTo(70, 240); x.stroke();
      x.fillStyle = "#d8d0c0"; x.fillRect(46, 160, 12, 6); for (let f = 0; f < 4; f++) x.fillRect(44 + f * 4, 150, 3, 12);
      vig(x, W, H, 0.6);
    }),
  };
})();
function drawArt(kind, seed) {
  if (NEWART[kind]) return NEWART[kind]();
  const r = seededRng(seed);
  const c = document.createElement("canvas");
  const wide = kind === "landscape";
  const W = (c.width = wide ? 320 : kind === "clock" ? 200 : 256);
  const H = (c.height = wide ? 220 : kind === "clock" ? 200 : 320);
  const x = c.getContext("2d");
  if (kind === "portrait") {
    const g = x.createLinearGradient(0, 0, 0, H); g.addColorStop(0, "#2a2018"); g.addColorStop(1, "#0e0a08");
    x.fillStyle = g; x.fillRect(0, 0, W, H);
    x.fillStyle = "#1a1210"; x.beginPath(); x.ellipse(128, 130, 74, 96, 0, 0, 6.3); x.fill(); // hair
    x.fillStyle = "#cbbf9f"; x.beginPath(); x.ellipse(128, 140, 50, 70, 0, 0, 6.3); x.fill(); // face
    x.fillStyle = "#050404"; x.beginPath(); x.ellipse(108, 128, 11, 15, 0, 0, 6.3); x.fill(); x.beginPath(); x.ellipse(148, 128, 11, 15, 0, 0, 6.3); x.fill(); // empty eyes
    x.strokeStyle = "#3a1a14"; x.lineWidth = 3; x.beginPath(); x.moveTo(98, 176); x.quadraticCurveTo(128, 200, 158, 176); x.stroke();
    x.fillStyle = "#1a1612"; x.fillRect(60, 232, 136, 90);
    x.strokeStyle = "rgba(0,0,0,0.5)"; x.lineWidth = 1; for (let i = 0; i < 20; i++) { x.beginPath(); x.moveTo(r() * W, r() * H); x.lineTo(r() * W, r() * H); x.stroke(); }
  } else if (kind === "landscape") {
    const g = x.createLinearGradient(0, 0, 0, H); g.addColorStop(0, "#2a2048"); g.addColorStop(0.6, "#8a4a38"); g.addColorStop(1, "#1a1a20");
    x.fillStyle = g; x.fillRect(0, 0, W, H);
    x.fillStyle = "#101418"; x.fillRect(0, 150, W, 70);
    for (let i = 0; i < 14; i++) { const px = r() * W, hh = 40 + r() * 60; x.fillStyle = "#0a0e0c"; x.beginPath(); x.moveTo(px - 14, 150); x.lineTo(px, 150 - hh); x.lineTo(px + 14, 150); x.fill(); }
    x.fillStyle = "#d8d4c8"; x.fillRect(214, 128, 3, 22); x.beginPath(); x.arc(215.5, 125, 3, 0, 6.3); x.fill(); // someone standing there
  } else if (kind === "family") {
    x.fillStyle = "#cfc6a8"; x.fillRect(0, 0, W, H);
    x.fillStyle = "#6a5a3e"; x.fillRect(14, 14, W - 28, H - 28);
    [[80, 150, 1], [128, 140, 1.1], [176, 170, 0.7]].forEach(([px, py, s], i) => {
      x.fillStyle = "#2a2018"; x.beginPath(); x.ellipse(px, py + 70 * s, 30 * s, 60 * s, 0, 0, 6.3); x.fill();
      x.fillStyle = "#b8a98a"; x.beginPath(); x.arc(px, py, 20 * s, 0, 6.3); x.fill();
      if (i === 1) { x.strokeStyle = "#1a0606"; x.lineWidth = 5; for (let k = 0; k < 14; k++) { x.beginPath(); x.moveTo(px - 24 + r() * 48, py - 24 + r() * 48); x.lineTo(px - 24 + r() * 48, py - 24 + r() * 48); x.stroke(); } }
    });
  } else if (kind === "child") {
    x.fillStyle = "#e0d8bc"; x.fillRect(0, 0, W, H);
    x.lineWidth = 4;
    x.strokeStyle = "#c8a020"; x.beginPath(); x.arc(210, 50, 22, 0, 6.3); x.stroke();
    x.strokeStyle = "#a03020"; x.strokeRect(30, 150, 80, 60); x.beginPath(); x.moveTo(24, 150); x.lineTo(70, 110); x.lineTo(116, 150); x.stroke();
    x.strokeStyle = "#2060a0";
    [[60, 250], [100, 250], [140, 260]].forEach(([px, py]) => { x.beginPath(); x.arc(px, py - 30, 9, 0, 6.3); x.moveTo(px, py - 21); x.lineTo(px, py + 10); x.moveTo(px - 12, py - 6); x.lineTo(px + 12, py - 6); x.moveTo(px, py + 10); x.lineTo(px - 8, py + 26); x.moveTo(px, py + 10); x.lineTo(px + 8, py + 26); x.stroke(); });
    x.strokeStyle = "#0a0a0a"; x.lineWidth = 6; // the tall black one standing behind them
    x.beginPath(); x.moveTo(210, 90); x.lineTo(210, 230); x.moveTo(210, 120); x.lineTo(160, 200); x.moveTo(210, 120); x.lineTo(250, 210); x.stroke();
    x.beginPath(); x.arc(210, 76, 14, 0, 6.3); x.stroke();
    x.strokeStyle = "#0a0a0a"; x.lineWidth = 2; for (let i = 0; i < 40; i++) { x.beginPath(); x.moveTo(190 + r() * 40, 62 + r() * 28); x.lineTo(190 + r() * 40, 62 + r() * 28); x.stroke(); }
  } else if (kind === "eyes") {
    x.fillStyle = "#050505"; x.fillRect(0, 0, W, H);
    for (let i = 0; i < 26; i++) {
      const px = 20 + r() * 216, py = 20 + r() * 280, s = 0.6 + r() * 1.1;
      x.fillStyle = "#e6e2cc"; x.beginPath(); x.ellipse(px, py, 20 * s, 10 * s, 0, 0, 6.3); x.fill();
      x.fillStyle = "#050505"; x.beginPath(); x.arc(px + (r() - 0.5) * 8, py, 6 * s, 0, 6.3); x.fill();
    }
  } else if (kind === "mirror") {
    const g = x.createLinearGradient(0, 0, W, H); g.addColorStop(0, "#1c2024"); g.addColorStop(1, "#080a0c");
    x.fillStyle = g; x.fillRect(0, 0, W, H);
    x.fillStyle = "rgba(210,215,225,0.1)"; x.beginPath(); x.ellipse(170, 150, 22, 34, 0, 0, 6.3); x.fill(); x.fillRect(150, 180, 40, 140); // someone standing behind you
    x.strokeStyle = "rgba(200,200,210,0.25)"; x.lineWidth = 1;
    for (let i = 0; i < 3; i++) { let px = r() * W, py = r() * 80; x.beginPath(); x.moveTo(px, py); for (let k = 0; k < 6; k++) { px += (r() - 0.5) * 40; py += 40; x.lineTo(px, py); } x.stroke(); }
  } else if (kind === "clock") {
    x.fillStyle = "#d8d2bc"; x.beginPath(); x.arc(100, 100, 92, 0, 6.3); x.fill();
    x.strokeStyle = "#1a1612"; x.lineWidth = 4; x.stroke();
    for (let i = 0; i < 12; i++) { const a = i * 0.5236; x.beginPath(); x.moveTo(100 + Math.sin(a) * 78, 100 - Math.cos(a) * 78); x.lineTo(100 + Math.sin(a) * 88, 100 - Math.cos(a) * 88); x.stroke(); }
    x.lineWidth = 6; x.beginPath(); x.moveTo(100, 100); x.lineTo(100, 38); x.stroke(); // stuck at 12
    x.beginPath(); x.moveTo(100, 100); x.lineTo(100, 28); x.stroke();
  }
  return c;
}
function addArt(kind, x, y, z, rot, h, seed, tilt) {
  const cv = drawArt(kind, seed);
  const w = h * (cv.width / cv.height);
  const nx = Math.sin(rot), nz = Math.cos(rot);
  const G = new THREE.Group();
  G.position.set(x + nx * 0.02, y, z + nz * 0.02);
  G.rotation.y = rot;
  G.rotation.z = tilt || 0;
  worldGroup.add(G);
  const frameCol = kind === "mirror" ? 0x7a7a74 : kind === "family" ? 0x1a1410 : 0x3a2a1a;
  const fr = new THREE.Mesh(new THREE.BoxGeometry(w + 0.08, h + 0.08, 0.03), new THREE.MeshStandardMaterial({ color: frameCol, roughness: 0.8 }));
  G.add(fr);
  const pic = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshStandardMaterial({ map: new THREE.CanvasTexture(cv), roughness: kind === "mirror" ? 0.2 : 1 }));
  pic.position.z = 0.017;
  G.add(pic);
}
function addWallDecor() {
  const P = Math.PI;
  // every picture is different: no kind is hung twice
  // hallway (north wall faces south; south wall faces north)
  addArt("maskA", 8.5, 1.65, 5.0, 0, 0.7, 1);
  addArt("family", 16.5, 1.6, 5.0, 0, 0.6, 7);
  addArt("clock", 14.2, 2.0, 9.0, P, 0.35, 9);
  // lobby (it runs from z 10 to z 13)
  addArt("portrait", 5.5, 1.7, 10.0, 0, 0.6, 16, 0.05);
  addArt("doll", 1.0, 1.7, 11.2, P / 2, 0.6, 18);
  // apartment 2 (olive)
  addArt("child", 7.95, 1.6, 3.0, -P / 2, 0.45, 22);
  // apartment 3 (mauve)
  // John's (dark red)
  addArt("handprints", 16.0, 1.6, 1.4, -P / 2, 0.5, 30);
  // floors: wood, carpet, tile where it belongs
  floorPatch("tile", 1, 10, 10, 3, 1.0, 0.004); // lobby (smaller now)
  floorPatch("plankDark", 6, 5, 14, 4, 1.0, 0.004); // hallway boards (four rows deep)
  floorPatch("plankDark", 1, 8, 5, 1, 1.0, 0.004); // the alcove outside the staff door
  floorPatch("runner", 6.4, 6.5, 13.2, 1.0, 1.0, 0.007); // runner down the middle
  floorPatch("plank", 12, 10, 3, 3, 1.0, 0.004); // side room 1
  floorPatch("carpet", 16, 10, 3, 3, 1.0, 0.004); // side room 5
  floorPatch("plank", 5, 0, 3, 4, 1.0, 0.004); // apartment 2
  floorPatch("carpet", 9, 0, 3, 4, 1.0, 0.004); // apartment 3
  floorPatch("plankDark", 13, 0, 3, 4, 1.0, 0.004); // John's
}


function drawPhotoWall() {
  const c = document.createElement("canvas");
  c.width = 512; c.height = 256;
  const x = c.getContext("2d");
  x.fillStyle = "#00000000"; x.clearRect(0, 0, 512, 256);
  for (let i = 0; i < 6; i++) {
    const px = 14 + (i % 3) * 164, py = 12 + Math.floor(i / 3) * 124;
    x.fillStyle = "#2a1c12"; x.fillRect(px, py, 150, 112);
    x.fillStyle = ["#b8a888", "#a89878", "#c0b090"][i % 3]; x.fillRect(px + 8, py + 8, 134, 96);
    x.fillStyle = "#3a2e22"; x.beginPath(); x.arc(px + 75, py + 48, 22, 0, 6.3); x.fill(); x.fillRect(px + 45, py + 70, 60, 34);
    x.fillStyle = "#d8cdb0"; x.beginPath(); x.arc(px + 75, py + 46, 17, 0, 6.3); x.fill();
    x.fillStyle = "#14100c"; x.fillRect(px + 66, py + 42, 5, 6); x.fillRect(px + 80, py + 42, 5, 6);
    if (i === 4) { x.fillStyle = "#b8a888"; x.fillRect(px + 8, py + 8, 134, 96); } // an empty frame
    if (i === 2) { x.strokeStyle = "#120c08"; x.lineWidth = 4; for (let k = 0; k < 9; k++) { x.beginPath(); x.moveTo(px + 40 + k * 8, py + 20); x.lineTo(px + 30 + k * 9, py + 90); x.stroke(); } }
  }
  return c;
}
function drawCalendar() {
  const c = document.createElement("canvas");
  c.width = 180; c.height = 240;
  const x = c.getContext("2d");
  x.fillStyle = "#e6dfc8"; x.fillRect(0, 0, 180, 240);
  x.fillStyle = "#8a1f1f"; x.fillRect(0, 0, 180, 36);
  x.fillStyle = "#e6dfc8"; x.font = "bold 20px Courier New"; x.fillText("SEPTEMBER", 28, 25);
  x.fillStyle = "#222"; x.font = "14px Courier New";
  for (let i = 0; i < 30; i++) x.fillText(String(i + 1), 10 + (i % 7) * 24, 62 + Math.floor(i / 7) * 36);
  x.strokeStyle = "#8a1010"; x.lineWidth = 2;
  [14, 20].forEach((n) => { const cx = 16 + ((n - 1) % 7) * 24, cy = 57 + Math.floor((n - 1) / 7) * 36; x.beginPath(); x.moveTo(cx - 8, cy - 8); x.lineTo(cx + 8, cy + 8); x.moveTo(cx + 8, cy - 8); x.lineTo(cx - 8, cy + 8); x.stroke(); });
  for (let k = 0; k < 3; k++) { const cx = 16 + 6 * 24, cy = 57 + 3 * 36; x.beginPath(); x.ellipse(cx, cy, 13 + k * 3, 11 + k * 3, k * 0.4, 0, 6.3); x.stroke(); }
  return c;
}
function drawStringBoard() {
  const c = document.createElement("canvas");
  c.width = 320; c.height = 360;
  const x = c.getContext("2d");
  x.fillStyle = "#6a5030"; x.fillRect(0, 0, 320, 360);
  const pins = [[60, 60], [240, 70], [70, 200], [250, 210], [160, 300], [160, 150]];
  x.strokeStyle = "#a01414"; x.lineWidth = 2;
  [[0, 5], [1, 5], [2, 5], [3, 5], [4, 5], [0, 1], [2, 4]].forEach(([p, q]) => { x.beginPath(); x.moveTo(pins[p][0], pins[p][1]); x.lineTo(pins[q][0], pins[q][1]); x.stroke(); });
  pins.forEach(([px, py], i) => {
    x.fillStyle = i === 5 ? "#14100c" : "#d8d0b8"; x.fillRect(px - 30, py - 26, 60, 52);
    x.fillStyle = i === 5 ? "#8a1010" : "#6a6050";
    if (i === 5) { x.font = "bold 40px Courier New"; x.fillText("?", px - 11, py + 14); } else { x.fillRect(px - 22, py - 18, 44, 24); x.fillStyle = "#3a3228"; for (let k = 0; k < 3; k++) x.fillRect(px - 22, py + 10 + k * 5, 44, 2); }
    x.fillStyle = "#a01414"; x.beginPath(); x.arc(px, py - 24, 4, 0, 6.3); x.fill();
  });
  return c;
}

// ---- the staff room ---------------------------------------------------------------------------
let carpetTex = null;
function getCarpetTexture() {
  if (carpetTex) return carpetTex;
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const x = c.getContext("2d");
  x.fillStyle = "#3d444c";
  x.fillRect(0, 0, 128, 128);
  for (let i = 0; i < 1800; i++) {
    const v = 50 + Math.floor(Math.random() * 40);
    x.fillStyle = `rgba(${v},${v + 4},${v + 10},${0.25 + Math.random() * 0.4})`;
    x.fillRect(Math.random() * 128, Math.random() * 128, 2, 2);
  }
  carpetTex = new THREE.CanvasTexture(c);
  carpetTex.wrapS = carpetTex.wrapT = THREE.RepeatWrapping;
  return carpetTex;
}

// The notice board over the desk: typed sheets and a sticky note pinned to cork. Used as the wall texture and as the close-up.
function drawStaffBoard(c) {
  const w = (c.width = 512);
  const h = (c.height = 640);
  const x = c.getContext("2d");
  let s = 4242;
  const r = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  x.fillStyle = "#8b6a42";
  x.fillRect(0, 0, w, h);
  for (let i = 0; i < 2600; i++) {
    x.fillStyle = `rgba(${60 + r() * 60},${40 + r() * 40},${20 + r() * 20},${0.25 + r() * 0.3})`;
    x.fillRect(r() * w, r() * h, 2 + r() * 3, 2 + r() * 3);
  }
  const sheet = (sx, sy, sw, sh, rot, lines, opt = {}) => {
    x.save();
    x.translate(sx + sw / 2, sy + sh / 2);
    x.rotate(rot);
    x.shadowColor = "rgba(0,0,0,0.5)";
    x.shadowBlur = 8;
    x.shadowOffsetY = 3;
    x.fillStyle = opt.bg || "#e7e2d2";
    x.fillRect(-sw / 2, -sh / 2, sw, sh);
    x.shadowColor = "transparent";
    x.fillStyle = "rgba(120,100,60,0.12)";
    x.fillRect(-sw / 2, -sh / 2, sw, 5);
    x.fillStyle = opt.ink || "#1d1d20";
    x.font = `${opt.size || 13}px "Courier New", monospace`;
    x.textBaseline = "top";
    lines.forEach((ln, i) => {
      if (ln[0] === "!") { x.fillStyle = "#8a1410"; ln = ln.slice(1); } else x.fillStyle = opt.ink || "#1d1d20";
      if (ln[0] === "#") { x.font = `bold ${(opt.size || 13) + 2}px "Courier New", monospace`; ln = ln.slice(1); } else x.font = `${opt.size || 13}px "Courier New", monospace`;
      x.fillText(ln, -sw / 2 + 12, -sh / 2 + 14 + i * ((opt.size || 13) + 5));
    });
    x.fillStyle = "#b02a22"; // the pin
    x.beginPath();
    x.arc(0, -sh / 2 + 9, 5, 0, 6.3);
    x.fill();
    x.restore();
  };
  sheet(22, 22, 226, 250, -0.03, ["#STAFF SCHEDULE", "", "MON  P. Dunn      7-3", "TUE  P. Dunn      7-3", "WED  (vacant)", "THU  P. Dunn      7-3", "FRI  P. Dunn      7-3", "NIGHTS  --- none ---", "", "!no one stays after dark", "!see rule #1"]);
  sheet(262, 30, 226, 262, 0.025, ["#APPOINTMENTS", "", "Sep 14  boiler inspection", "!        CANCELLED", "Sep 20  plumber, unit 4", "        'noises in walls'", "Sep 24  elevator repair", "        no show", "Sep 28  pest control", "!        refused to enter", "        'not mice'"]);
  sheet(30, 292, 250, 262, 0.02, ["#RENT - OCTOBER", "", "Apt 1   paid", "Apt 2   paid", "Apt 3   paid", "Apt 4   J. -----------", "!        2 MONTHS PAST DUE", "", "Notice sent  Sep 12", "Notice sent  Oct  1", "!no answer. lights always on"]);
  sheet(296, 322, 190, 150, -0.05, ["Don't knock on 4", "after dark.", "", "Don't open the", "cellar. Ever.", "          - Mgr"], { bg: "#e8d86a", ink: "#2a2418", size: 16 });
  sheet(280, 486, 214, 128, 0.03, ["#RULES", "1 lights stay on", "2 never the cellar", "3 if you hear it", "  walking, leave"], { size: 14 });
  // coffee stain
  x.strokeStyle = "rgba(90,56,24,0.3)";
  x.lineWidth = 6;
  x.beginPath();
  x.arc(110, 590, 30, 0.4, 5.6);
  x.stroke();
  return c;
}

let buzz = null;
const DRAIN = { x: 4.55, z: 6.55 };
function addStaffRoom() {
  const g = (rx, rz) => [rx, rz];
  // carpet
  const t = getCarpetTexture().clone();
  t.repeat.set(4 / 0.8, 2 / 0.8);
  t.needsUpdate = true;
  const carpet = new THREE.Mesh(new THREE.PlaneGeometry(4, 2), new THREE.MeshStandardMaterial({ map: t, roughness: 1 }));
  carpet.rotation.x = -Math.PI / 2;
  carpet.position.set(3, 0.007, 6);
  worldGroup.add(carpet);
  // stains in the carpet, worst round the drain
  [[3.7, 6.4, 0.9, 0.6, 0.4, 0x24211d], [4.3, 6.7, 0.7, 0.5, 1.2, 0x222a1e], [2.2, 6.0, 0.5, 0.35, 0.7, 0x2a1f1a], [1.9, 5.5, 0.4, 0.3, 2.2, 0x2b2a22]].forEach(([x, z, w, d, rot, col]) => {
    const m = addBox(w, 0.004, d, x, 0.01, z, col);
    m.rotation.y = rot;
  });
  // the drain in the corner: bare concrete where the carpet gives out, a rusted grate, green slime
  addBox(0.95, 0.012, 0.95, DRAIN.x, 0.012, DRAIN.z, 0x4b4a45);
  addBox(0.62, 0.016, 0.62, DRAIN.x, 0.02, DRAIN.z, 0x14110e);
  for (let i = 0; i < 5; i++) addBox(0.06, 0.02, 0.6, DRAIN.x - 0.24 + i * 0.12, 0.028, DRAIN.z, 0x6a4630);
  addBox(0.85, 0.006, 0.45, DRAIN.x - 0.05, 0.016, DRAIN.z + 0.12, 0x2b3a22).rotation.y = 0.5; // slime
  addBox(0.4, 0.006, 0.3, DRAIN.x + 0.1, 0.017, DRAIN.z - 0.2, 0x1d2a18).rotation.y = -0.4;
  // shelf of cleaning supplies on the west wall
  const sh = new THREE.Group();
  sh.position.set(1.2, 0, 6.3);
  worldGroup.add(sh);
  buildTarget = sh;
  const wood = 0x3a2a1c;
  [[0.02, 0.02, 0.66, 0.04], [0.02, 0.02, -0.66, 0.04]].forEach(() => {});
  addBox(0.04, 1.8, 0.04, 0, 0.9, -0.66, wood);
  addBox(0.04, 1.8, 0.04, 0, 0.9, 0.66, wood);
  const boards = [0.05, 0.55, 1.0, 1.45];
  boards.forEach((y) => addBox(0.34, 0.035, 1.36, 0, y, 0, wood));
  let seed = 77;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const cyl = (rt, rb, hgt, x, y, z, col) => {
    const m = new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, hgt, 8), new THREE.MeshStandardMaterial({ color: col, roughness: 0.6 }));
    m.position.set(x, y, z);
    sh.add(m);
    return m;
  };
  const bottleCols = [0x3a6ea5, 0xb8b030, 0x4aa05a, 0xc8c8c0, 0xa03a3a, 0x7a4aa0];
  boards.forEach((y, row) => {
    for (let i = 0; i < 6; i++) {
      const z = -0.55 + i * 0.22 + (rnd() - 0.5) * 0.06;
      const kind = (row + i) % 4;
      if (kind === 0) cyl(0.05, 0.06, 0.24, 0, y + 0.14, z, bottleCols[Math.floor(rnd() * 6)]); // bottle
      else if (kind === 1) { // spray bottle
        cyl(0.045, 0.045, 0.2, 0, y + 0.12, z, bottleCols[Math.floor(rnd() * 6)]);
        addBox(0.1, 0.04, 0.05, 0.02, y + 0.26, z, 0x222222);
      } else if (kind === 2) cyl(0.07, 0.07, 0.12, 0, y + 0.08, z, 0xd9d6c8); // paper towel roll
      else addBox(0.14, 0.22, 0.1, 0, y + 0.13, z, row % 2 ? 0xd8d8d0 : 0x3a5a8a); // jug / box
    }
  });
  addBox(0.12, 0.05, 0.2, 0, 1.52, 0.1, 0xc9b020); // rubber gloves
  buildTarget = null;
  addSolid(1.2, 6.3, 0.4, 1.4);
  // a mop and bucket in the north-west corner
  cyl(0.18, 0.14, 0.3, 1.45, 0.15, 5.4, 0x6a6c70);
  const pole = cyl(0.015, 0.015, 1.5, 1.2, 0.75, 5.2, 0x8a6a40);
  pole.rotation.z = 0.12;
  addBox(0.22, 0.07, 0.16, 1.45, 0.38, 5.4, 0x8a867a);
  addSolid(1.45, 5.4, 0.35, 0.35);
  // the desk against the north wall, a chair, papers, a pile of folders
  const desk = new THREE.Group();
  desk.position.set(4.0, 0, 5.4);
  worldGroup.add(desk);
  buildTarget = desk;
  addBox(1.2, 0.05, 0.55, 0, 0.74, 0, 0x4b3a28);
  [[-0.55, -0.22], [0.55, -0.22], [-0.55, 0.22], [0.55, 0.22]].forEach(([x, z]) => addBox(0.05, 0.72, 0.05, x, 0.36, z, 0x2f2218));
  addBox(0.45, 0.3, 0.5, -0.33, 0.58, 0, 0x3a2c1e); // drawers
  addBox(0.3, 0.04, 0.24, 0.35, 0.79, 0.05, 0xc8c2ae).rotation.y = 0.2; // loose papers
  addBox(0.26, 0.05, 0.2, -0.3, 0.8, -0.08, 0x8a7a50); // folders
  addBox(0.26, 0.05, 0.2, -0.3, 0.85, -0.08, 0x5a6a50).rotation.y = 0.15;
  buildTarget = null;
  addSolid(4.0, 5.4, 1.2, 0.55);
  const chair = new THREE.Group();
  chair.position.set(4.35, 0, 6.0);
  chair.rotation.y = Math.PI + 0.25;
  worldGroup.add(chair);
  buildTarget = chair;
  addBox(0.42, 0.05, 0.42, 0, 0.46, 0, 0x2a2a30);
  addBox(0.42, 0.5, 0.05, 0, 0.78, -0.19, 0x2a2a30);
  addBox(0.05, 0.44, 0.05, 0, 0.22, 0, 0x1a1a1c);
  buildTarget = null;
  addSolid(4.35, 6.0, 0.4, 0.4);
  // the cork board behind the desk, and the sheets pinned to it
  addBox(1.08, 1.32, 0.04, 4.0, 1.7, 5.03, 0x3a2a1c);
  const board = new THREE.Mesh(new THREE.PlaneGeometry(0.98, 1.22), new THREE.MeshStandardMaterial({ map: new THREE.CanvasTexture(drawStaffBoard(document.createElement("canvas"))), roughness: 1 }));
  board.position.set(4.0, 1.7, 5.06);
  worldGroup.add(board);
  // flies round the drain
  flies = [];
  const flyMat = new THREE.MeshBasicMaterial({ color: 0x050505 });
  for (let i = 0; i < 9; i++) {
    const f = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.012, 0.03), flyMat);
    worldGroup.add(f);
    flies.push({ m: f, ph: Math.random() * 20, r: 0.15 + Math.random() * 0.4, sp: 2.5 + Math.random() * 3, y: 0.2 + Math.random() * 0.5 });
  }
}
function updateFlies(dt) {
  if (!flies.length) return;
  const T = gameplayMs / 1000;
  flies.forEach((f) => {
    const a = T * f.sp + f.ph;
    f.m.position.set(
      DRAIN.x + Math.cos(a) * f.r + Math.sin(a * 3.1) * 0.06,
      f.y + Math.sin(a * 1.7) * 0.12 + Math.sin(a * 9) * 0.015,
      DRAIN.z + Math.sin(a * 1.3) * f.r + Math.cos(a * 4.2) * 0.06
    );
    f.m.rotation.y = a;
  });
  // the buzzing, louder the closer you are to the drain
  if (audioCtx && state.settings.soundOn) {
    if (!buzz) {
      const gain = audioCtx.createGain();
      gain.gain.value = 0;
      const bp = audioCtx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = 650;
      bp.Q.value = 1.4;
      const trem = audioCtx.createGain();
      trem.gain.value = 0.6;
      const lfo = audioCtx.createOscillator();
      lfo.frequency.value = 29;
      const lfoG = audioCtx.createGain();
      lfoG.gain.value = 0.4;
      lfo.connect(lfoG).connect(trem.gain);
      [118, 124, 131].forEach((f) => {
        const o = audioCtx.createOscillator();
        o.type = "sawtooth";
        o.frequency.value = f;
        o.connect(bp);
        o.start();
      });
      lfo.start();
      bp.connect(trem).connect(gain).connect(audioCtx.destination);
      buzz = gain;
    }
    const p = yawObject.position;
    const d = Math.hypot(p.x - DRAIN.x, p.z - DRAIN.z);
    const want = state.phase === "explore" && p.x < 21 && p.z < 10 ? Math.pow(Math.max(0, 1 - d / 5.5), 2) * 0.05 : 0;
    buzz.gain.setTargetAtTime(want, audioCtx.currentTime, 0.15);
  } else if (buzz) buzz.gain.setTargetAtTime(0, audioCtx.currentTime, 0.1);
}

// ---- second floor: simple, detailed apartments behind real doors ----
function addFloor2() {
  const P = Math.PI;
  // corridor: boards, a runner, a few pictures, two weak sconces
  floorPatch("plankDark", 23, 5, 22, 3, 1.0, 0.004);
  floorPatch("runner", 23.4, 5.5, 21.2, 1.0, 1.0, 0.007);
  [["house", 27, 0], ["portrait", 37.5, 0], ["eyes", 31.5, 1], ["child", 41.5, 1]].forEach(([k, x, s], i) =>
    addArt(k, x, 1.65, s ? 8.0 : 5.0, s ? P : 0, 0.5, 40 + i, (i % 3 - 1) * 0.03)
  );
  [31.5, 41].forEach((x, i) => {
    addBox(0.2, 0.14, 0.1, x, 2.3, 5.1, 0x2a2420);
    const l = new THREE.PointLight(0xffb060, 0.35, 4.2, 2);
    l.position.set(x, 2.2, 5.5);
    worldGroup.add(l);
    flickerLights.push({ light: l, base: 0.35, phase: 2 + i * 3.1 });
  });
  F2_ROOMS.forEach(buildF2Room);
  INTERCOMS.forEach(buildIntercom);
  const { c, r } = UPSTAIRS_PASSAGE;
  floorPatch("plankDark", c, r, 1, 1, 1, 0.004);
  addBox(1, 0.72, 1, c + 0.5, WALL_HEIGHT - 0.36, r + 0.5, 0x3c3428);
  const sign = new THREE.MeshStandardMaterial({ map: makeSignTexture("PASSAGE", "#242b24", "#c7b485"), roughness: 0.9 });
  for (const side of [-1, 1]) {
    const x = c + 0.5 + side * 0.51;
    const plate = new THREE.Mesh(new THREE.PlaneGeometry(0.7, 0.17), sign);
    plate.position.set(x, WALL_HEIGHT - 0.5, r + 0.5);
    plate.rotation.y = side * P / 2;
    worldGroup.add(plate);
  }
}
function buildF2Room(r) {
  const N = r.side === "N";
  const X = (u) => r.c0 + u;
  const Z = (v) => (N ? 1 + v : 12 - v);
  const b = (u, v, w, d, h, y, color, solid) => {
    const m = addBox(w, h, d, X(u), y, Z(v), color);
    if (solid) addSolid(X(u), Z(v), w, d);
    return m;
  };
  const rot = N ? 0 : Math.PI; // pictures on the far wall face the door
  floorPatch(r.floor, r.c0, N ? 1 : 9, r.w, 3, 1.0, 0.004);
  // skirting along the far and side walls
  const trim = { f2a: 0xcfc4a0, f2b: 0xd8c6cc, f2c: 0x2a1c14, f2d: 0x1c1010, hall: 0x4a4038 }[r.wall] || 0x4a4038;
  b(r.w / 2, 0.04, r.w - 0.06, 0.03, 0.12, 0.06, trim);
  b(0.04, r.id === "f2s2" ? 2 : 1.5, 0.03, r.id === "f2s2" ? 1.9 : 2.9, 0.12, 0.06, trim);
  b(r.w - 0.04, r.id === "f2s1" ? 2 : 1.5, 0.03, r.id === "f2s1" ? 1.9 : 2.9, 0.12, 0.06, trim);
  const L = r.layout;
  if (L === "lobby") {
    b(2.8, 0.4, 1.2, 0.4, 0.45, 0.22, 0x3a2a1c, true); // bench
    b(2.8, 0.7, 1.2, 0.05, 0.4, 0.45, 0x2a1c12);
    b(0.4, 0.8, 0.3, 0.3, 0.3, 0.2, 0x3a2a1c); // dead plant in a pot
    for (let i = 0; i < 4; i++) { const s = b(0.3 + i * 0.025, 0.8, 0.02, 0.03, 0.7, 0.9, 0x3a3320); s.rotation.z = (i - 1.5) * 0.3; }
    addBox(0.7, 0.9, 0.04, X(2.4), 1.5, Z(0.04), 0x2a2218); // directory board
    addBox(0.62, 0.8, 0.02, X(2.4), 1.5, Z(0.065), 0xcfc6a8);
  } else if (L === "bedroom") {
    b(3.1, 1.1, 1.0, 1.95, 0.3, 0.2, 0x3a2a22, true); // bed
    b(3.1, 1.1, 0.92, 1.85, 0.14, 0.4, 0xb9b3a4);
    b(3.1, 0.3, 0.7, 0.3, 0.1, 0.52, 0xd8d4c8);
    b(3.1, 1.5, 0.92, 1.1, 0.06, 0.5, r.accent);
    b(3.1, 0.05, 1.0, 0.06, 0.8, 0.5, 0x2a1c14);
    b(2.35, 0.3, 0.4, 0.4, 0.45, 0.22, 0x3a2e24, true); // nightstand + glass
    b(2.35, 0.3, 0.07, 0.07, 0.12, 0.5, 0x8fa0a8);
    b(0.55, 0.35, 0.5, 0.9, 2.0, 1.0, 0x3a2e24, true); // wardrobe
    b(0.28, 0.62, 0.02, 0.02, 0.5, 1.0, 0x1a1410);
    b(1.7, 2.0, 1.7, 1.1, 0.012, 0.01, r.accent); // rug
    addArt("figure", X(2.0), 1.75, Z(0.03), rot, 0.4, 61);
  } else if (L === "kitchen") {
    b(0.35, 0.6, 0.6, 0.6, 0.9, 0.45, 0x2a2a2c, true); // stove
    b(0.35, 1.6, 0.6, 1.2, 0.9, 0.45, 0xcfc8b8, true); // counter
    b(0.34, 1.6, 0.62, 1.2, 0.04, 0.92, 0x2a2622);
    b(0.34, 1.6, 0.4, 0.5, 0.06, 0.95, 0x7a8286); // sink
    b(3.55, 0.45, 0.7, 0.7, 1.8, 0.9, 0xd8d6cc, true); // fridge
    b(3.18, 0.45, 0.03, 0.04, 1.2, 1.2, 0x8a8a86);
    b(2.1, 1.7, 0.9, 0.9, 0.75, 0.38, 0x5a4026, true); // table
    b(1.45, 1.7, 0.4, 0.4, 0.45, 0.22, 0x3a2a1c, true);
    b(2.75, 1.7, 0.4, 0.4, 0.45, 0.22, 0x3a2a1c, true);
    b(2.1, 1.7, 0.2, 0.2, 0.06, 0.78, 0xb8b0a0); // one plate
    addArt("clock", X(2.0), 2.0, Z(0.03), rot, 0.3, 62);
  } else if (L === "study") {
    b(1.4, 0.45, 1.3, 0.65, 0.75, 0.38, 0x4a3420, true); // desk
    b(1.4, 1.1, 0.45, 0.45, 0.5, 0.25, 0x2a1c14); // chair
    b(1.0, 0.4, 0.14, 0.14, 0.2, 0.85, 0x6a6a5a); // lamp
    b(3.2, 0.25, 1.2, 0.3, 1.9, 0.95, 0x3a2a1c, true); // bookshelf
    for (let i = 0; i < 10; i++) b(2.7 + i * 0.1, 0.25, 0.07, 0.24, 0.3, 0.55 + (i % 4) * 0.4, [0x5a2a2a, 0x2a3a4a, 0x4a4a2a, 0x3a2a3a][i % 4]);
    b(3.2, 2.0, 0.8, 0.8, 0.8, 0.4, 0x4a3a30, true); // armchair
    addArt("house", X(0.04 + 0.01), 1.7, Z(1.5), Math.PI / 2, 0.45, 63);
  } else if (L === "utility") {
    b(1.0, 0.2, 1.6, 0.35, 1.8, 0.9, 0x4a4036, true); // shelving
    [0.4, 0.9, 1.4].forEach((y, i) => { b(1.0, 0.2, 1.6, 0.4, 0.03, y, 0x2a2420); b(0.6 + i * 0.3, 0.2, 0.14, 0.14, 0.2, y + 0.1, [0x3a5a8a, 0x8a8a3a, 0x7a3a3a][i]); });
    b(0.3, 1.0, 0.32, 0.32, 0.34, 0.17, 0x6a6e70); // bucket + mop
    const mop = b(0.9, 1.2, 0.03, 0.03, 1.4, 0.7, 0x8a7a5a); mop.rotation.z = 0.12;
    addBox(0.04, 0.3, 0.45, 43.04, 1.35, Z(1.4), 0x2a2218); // key board
    addBox(0.02, 0.1, 0.05, 43.08, 1.35, Z(1.4), 0x8a7a40);
  } else if (L === "vacant") {
    b(2.05, 1.15, 0.85, 1.65, 0.18, 0.1, 0x8a8478, true); // mattress shifted away from the passage
    b(2.05, 0.92, 0.7, 0.6, 0.012, 0.19, 0x2a0a0a);
    b(0.23, 0.95, 0.35, 0.68, 0.06, 0.76, 0x504134); // shelf with a spare battery
    b(0.09, 0.95, 0.08, 0.43, 0.28, 0.64, 0x32291e);
    b(1.0, 1.2, 0.5, 0.5, 0.05, 0.45, 0x3a2a1c, true); // a chair facing the corner
    b(1.0, 1.0, 0.5, 0.05, 0.5, 0.7, 0x3a2a1c);
    b(1.0, 1.2, 0.06, 0.06, 0.4, 0.2, 0x3a2a1c);
    b(1.8, 1.0, 1.2, 1.0, 0.012, 0.01, 0x1a1210);
  } else if (L === "tv") {
    b(2.0, 0.35, 1.0, 0.5, 0.5, 0.25, 0x3a2a1c, true); // stand
    b(2.0, 0.35, 0.8, 0.45, 0.55, 0.77, 0x161618, true); // set
    const scr = new THREE.Mesh(new THREE.PlaneGeometry(0.64, 0.4), new THREE.MeshStandardMaterial({ color: 0x0a0c0a, emissive: 0x050805, roughness: 0.2 }));
    scr.position.set(X(2.0), 0.77, Z(0.35) + (N ? 0.23 : -0.23));
    scr.rotation.y = rot;
    worldGroup.add(scr);
    upstairsTvScreen = scr.material;
    b(2.8, 2.58, 0.7, 0.7, 0.8, 0.4, 0x4a3a30, true); // chair leaves the route to the TV clear
    b(2.8, 2.81, 0.7, 0.15, 0.5, 0.9, 0x4a3a30);
    b(3.3, 1.1, 0.4, 0.4, 0.5, 0.25, 0x3a2a1c, true); // side table + remote
    b(3.3, 1.1, 0.06, 0.16, 0.03, 0.52, 0x1a1a1a);
    b(1.8, 1.4, 2.2, 1.6, 0.012, 0.01, 0x4a2a2a);
  } else if (L === "nursery") {
    b(3.0, 1.1, 0.8, 1.3, 0.12, 0.4, 0x6a5a3a, true); // crib
    [[-0.38, -0.62], [0.38, -0.62], [-0.38, 0.62], [0.38, 0.62]].forEach(([dx, dz]) => b(3.0 + dx, 1.1 + dz, 0.05, 0.05, 0.9, 0.45, 0x6a5a3a));
    for (let i = 0; i < 7; i++) b(2.65 + i * 0.12, 1.72, 0.02, 0.02, 0.5, 0.65, 0x8a7a5a);
    b(1.2, 0.3, 1.0, 0.45, 0.9, 0.45, 0x5a4a3a, true); // dresser
    b(1.2, 0.3, 0.9, 0.04, 0.8, 0.5, 0x3a2a1c);
    b(0.5, 1.9, 0.6, 0.8, 0.7, 0.4, 0x4a3a2a, true); // rocking chair
    b(0.5, 2.15, 0.06, 0.8, 0.75, 0.9, 0x4a3a2a);
    b(2.0, 2.0, 1.8, 1.6, 0.012, 0.01, 0x8a5a6a); // rug
    const mob = new THREE.Group();
    mob.position.set(X(3.0), 2.6, Z(1.1));
    [0, 1, 2, 3].forEach((i) => { const a = i * 1.57; const s = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.1, 0.08), new THREE.MeshStandardMaterial({ color: [0xcfa0a0, 0xa0b0cf, 0xcfcf90, 0xb0cfa0][i] })); s.position.set(Math.cos(a) * 0.25, -0.35, Math.sin(a) * 0.25); mob.add(s); const st = new THREE.Mesh(new THREE.BoxGeometry(0.01, 0.35, 0.01), new THREE.MeshStandardMaterial({ color: 0x555555 })); st.position.set(Math.cos(a) * 0.25, -0.17, Math.sin(a) * 0.25); mob.add(st); });
    worldGroup.add(mob);
    swayers.push({ grp: mob, phase: 1.1 });
    const nl = new THREE.PointLight(0xffb070, 0.3, 3.2, 2);
    nl.position.set(X(1.2), 1.25, Z(0.5));
    worldGroup.add(nl);
  } else if (L === "bathroom") {
    b(3.55, 1.0, 0.8, 1.9, 0.5, 0.25, 0xd8d6cc, true); // tub
    b(3.55, 1.0, 0.68, 1.75, 0.04, 0.5, 0x5a6a5a); // dirty water
    b(0.5, 0.45, 0.4, 0.6, 0.4, 0.2, 0xd8d6cc, true); // toilet
    b(0.5, 0.4, 0.36, 0.1, 0.4, 0.6, 0xd8d6cc);
    b(1.5, 0.5, 0.5, 0.35, 0.85, 0.42, 0xd8d6cc, true); // sink
    addArt("mirror", X(1.5), 1.7, Z(0.03), rot, 0.6, 64);
    b(3.55, 0.35, 0.75, 0.15, 0.04, 2.0, 0xaaaa9a); // shower rail
  } else if (L === "meters") {
    b(1.0, 0.7, 0.9, 0.1, 1.2, 1.3, 0x4a4d4f);
    for (let i = 0; i < 4; i++) { b(0.5 + i * 0.25, 0.7, 0.14, 0.04, 0.14, 1.55, 0xcfc6a8); b(0.5 + i * 0.25, 0.7, 0.02, 0.05, 0.08, 1.55, 0x8a1010); }
    b(0.2, 1.4, 0.4, 0.2, 1.0, 0.5, 0x2a2c2e, true); // a cabinet
  }
}

// Basement, upstairs: the extra levels live in the far east of the map.
function addLevels() {
  // basement (cols 46-69): boiler room, storage room, corridor blocked by rubble
  addBox(1.4, 0.8, 0.6, 50.5, 0.4, 1.5, 0x3a2a1c); // workbench
  addSolid(50.5, 1.5, 1.4, 0.6);
  // The basement chapter places the boiler and its collider together.
  addBox(0.8, 0.5, 0.5, 50.5, 0.25, 9.4, 0x3a2a1c); // crate with the batteries on it
  addSolid(50.5, 9.4, 0.8, 0.5);
  addBox(0.7, 0.7, 0.7, 53.4, 0.35, 10.4, 0x2f2a22);
  addSolid(53.4, 10.4, 0.7, 0.7);
  // flickering STAFF sign over the staff door, on the lobby side
  staffSignMat = new THREE.MeshBasicMaterial({ map: makeSignTexture("STAFF", "#10140f", "#d7e6a8"), fog: false }); // fog-free: you see it flicker from the front door
  const staffSign = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 0.225), staffSignMat);
  staffSign.position.set(3.5, 2.82, 8.02);
  worldGroup.add(staffSign);
  // a soft halo round the sign so the flicker reads from across the lobby
  const hc = document.createElement("canvas");
  hc.width = hc.height = 64;
  const hx = hc.getContext("2d");
  const hg = hx.createRadialGradient(32, 32, 2, 32, 32, 32);
  hg.addColorStop(0, "rgba(215,230,168,0.9)");
  hg.addColorStop(0.4, "rgba(160,190,110,0.28)");
  hg.addColorStop(1, "rgba(0,0,0,0)");
  hx.fillStyle = hg;
  hx.fillRect(0, 0, 64, 64);
  staffHaloMat = new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(hc), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
  const halo = new THREE.Mesh(new THREE.PlaneGeometry(3.2, 1.6), staffHaloMat);
  halo.position.set(3.5, 2.82, 8.04);
  worldGroup.add(halo);
  staffSignLight = new THREE.PointLight(0xd7e6a8, STAFF_SIGN_LEVEL, 8, 2);
  staffSignLight.position.set(3.5, 2.6, 8.4);
  worldGroup.add(staffSignLight);
  // staff room (west end of the hallway): shelf, mop bucket, breaker panel
  if (yawObject.position.x < 21) addStaffRoom();
  if (levelOf(yawObject.position.x) === 1) addFloor2();
  buildTenantRescue();
  if (yawObject.position.x >= 46 && yawObject.position.z > 13.5) addFinale();
  // faint bulbs so each level isn't a void (only built for the level you're on)
  const px = yawObject.position.x;
  const bulbs = px >= 46 ? (yawObject.position.z >= 13 ? [[50.5, 2.5, 3.0], [50.5, 2.5, 9.5], [57, 2.5, 3.5]] : []) : px >= 21 ? [[25, 2.5, 6.5], [31, 2.5, 6.5], [37, 2.5, 6.5], [43, 2.5, 6.5]] : [];
  bulbs.forEach(([x, y, z]) => {
    const l = new THREE.PointLight(0x8fa0b8, 0.3, 7, 2);
    l.position.set(x, y, z);
    worldGroup.add(l);
  });
}

// A single street lamp: a dark pole, a lamp head, and a real warm light
// source — meant to be one of only two visible light sources on an
// otherwise empty, dark street (the other being the door's glow).
function addStreetLight(x, z, armDir) {
  const dir = armDir == null ? 1 : armDir; // which way the arm reaches (+z = over the road)
  const poleMat = new THREE.MeshStandardMaterial({ color: 0x2a2c2e, roughness: 0.7, metalness: 0.4 });
  const pole = new THREE.Mesh(new THREE.BoxGeometry(0.14, 4.4, 0.14), poleMat);
  pole.position.set(x, 2.2, z);
  worldGroup.add(pole);
  addBox(0.3, 0.25, 0.3, x, 0.12, z, 0x222426); // base
  const arm = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.09, 1.0), poleMat);
  arm.position.set(x, 4.35, z + 0.5 * dir);
  worldGroup.add(arm);
  const head = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.12, 0.3), new THREE.MeshStandardMaterial({ color: 0x3a3c3e, roughness: 0.6 }));
  head.position.set(x, 4.36, z + 1.0 * dir);
  worldGroup.add(head);
  const glass = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.04, 0.24), new THREE.MeshBasicMaterial({ color: 0xfff1cc }));
  glass.position.set(x, 4.29, z + 1.0 * dir);
  worldGroup.add(glass);
  // a soft cone of light you can see falling from it
  const cone = new THREE.Mesh(
    new THREE.CylinderGeometry(0.25, 2.6, 4.2, 20, 1, true),
    new THREE.MeshBasicMaterial({ color: 0xffe9b8, transparent: true, opacity: 0.02, depthWrite: false, side: THREE.DoubleSide, fog: false })
  );
  cone.position.set(x, 2.15, z + 1.0 * dir);
  worldGroup.add(cone);
  const lamp = new THREE.PointLight(0xffecc4, 42, 24, 2);
  lamp.position.set(x, 4.1, z + 1.0 * dir);
  worldGroup.add(lamp);
  return lamp;
}

// A creepy old reception desk: a dark, worn desk with a single dim,
// flickering lamp — barely enough light to see the desk itself, let alone
// the room around it.
// Built in its own frame (x along the desk, +z = customer side), then turned so the
// customer side faces east into the lobby and the drawers/chair are on the west-wall side.
// a side table with an old radio
function addLobbyExtras() {
  // (the radio and its side table were removed)
}

function addGroundServiceRoute() {
  const { c, r } = GROUND_SERVICE_PASSAGE;
  floorPatch("plankDark", c, r, 1, 1, 1, 0.004);
  floorPatch("plankDark", 11, 12, 1, 1, 1, 0.004);
  addBox(1, 0.72, 1, c + 0.5, WALL_HEIGHT - 0.36, r + 0.5, 0x3c3428);
  addSofa(13.85, 12.54);
  addBox(0.5, 0.06, 0.68, 12.29, 0.74, 10.46, 0x504133);
  addBox(0.12, 0.26, 0.35, 12.08, 0.6, 10.46, 0x33291f);

  const sign = (text, x, y, z, yaw) => {
    const material = new THREE.MeshStandardMaterial({
      map: makeSignTexture(text, "#26312a", "#e0d4a4"), roughness: 0.9,
    });
    const plate = new THREE.Mesh(new THREE.PlaneGeometry(0.82, 0.205), material);
    plate.position.set(x, y, z);
    plate.rotation.y = yaw;
    worldGroup.add(plate);
  };
  sign("BACK EXIT", 17.5, 2.78, 8.98, Math.PI);
  sign("LOBBY", 16.02, 2.65, 11.5, Math.PI / 2);
  sign("APT 5", 14.98, 2.65, 11.5, -Math.PI / 2);
  sign("LOBBY", 12.02, 2.78, 12.5, Math.PI / 2);
  sign("SERVICE", 10.98, 2.78, 12.5, -Math.PI / 2);
}

function playStatic(x, z) {
  if (!audioReady()) return;
  const t = audioCtx.currentTime;
  const n = audioCtx.createBufferSource();
  const bp = audioCtx.createBiquadFilter();
  const g = audioCtx.createGain();
  n.buffer = noiseBuf;
  n.loop = true;
  bp.type = "bandpass";
  bp.Q.value = 2;
  bp.frequency.setValueAtTime(900, t);
  bp.frequency.linearRampToValueAtTime(2600, t + 0.5);
  bp.frequency.linearRampToValueAtTime(1200, t + 1.1);
  bp.frequency.linearRampToValueAtTime(3200, t + 1.8);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(0.22, t + 0.1);
  g.gain.setValueAtTime(0.22, t + 1.4);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 2.0);
  n.connect(bp).connect(g).connect(Number.isFinite(x) ? spatialNode(x, z, 1.4) : audioCtx.destination);
  n.start(t);
  n.stop(t + 2.1);
}

function addReceptionDesk(cx, cz) {
  const G = new THREE.Group();
  G.position.set(cx, 0, cz);
  G.rotation.y = Math.PI / 2;
  buildTarget = G;
  const x = 0;
  const z = 0;
  addSolid(cx, cz, 0.72, 1.72);
  addSolid(cx - 0.85, cz + 0.2, 0.5, 0.5); // its chair
  const open = state.flags.drawers || 0;
  addBox(1.6, 0.7, 0.6, x, 0.35, z, 0x4a3826);
  addBox(1.72, 0.05, 0.72, x, 0.725, z, 0x5d4631); // top
  const zf = z - 0.3;
  for (let i = 0; i < 3; i++) {
    const y = 0.2 + i * 0.19;
    const o = i < open ? 0.28 : 0;
    addBox(0.5, 0.16, 0.03, x + 0.45, y, zf - 0.015 - o, 0x6a5238);
    addBox(0.1, 0.02, 0.03, x + 0.45, y, zf - 0.04 - o, 0xb8963a); // pull
    if (i < open) {
      addBox(0.46, 0.03, 0.28, x + 0.45, y - 0.07, zf - 0.14, 0x1a1510);
      addBox(0.02, 0.1, 0.28, x + 0.22, y - 0.03, zf - 0.14, 0x1a1510);
      addBox(0.02, 0.1, 0.28, x + 0.68, y - 0.03, zf - 0.14, 0x1a1510);
    }
  }
  if (open >= 3 && !state.inventory.staffKey) {
    addKeyModel(x + 0.45, 0.545, zf - 0.14); // the staff key, lying in the open drawer
  }
  // things on the desk: old monitor, phone, bell, papers, pens, the guest log
  addBox(0.2, 0.03, 0.15, x - 0.55, 0.765, z - 0.15, 0x1a1a18);
  addBox(0.36, 0.28, 0.3, x - 0.55, 0.92, z - 0.15, 0x2a2a28);
  const screen = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.2, 0.01), new THREE.MeshStandardMaterial({ color: 0x0a0f0c, emissive: 0x08150d }));
  screen.position.set(x - 0.55, 0.93, z);
  G.add(screen);
  addBox(0.16, 0.06, 0.2, x + 0.62, 0.78, z + 0.1, 0x15151a);
  addBox(0.14, 0.03, 0.04, x + 0.62, 0.82, z + 0.1, 0x0c0c10);
  addBox(0.07, 0.04, 0.07, x + 0.65, 0.77, z - 0.1, 0xb8963a);
  addBox(0.25, 0.04, 0.18, x - 0.05, 0.77, z - 0.15, 0xcfc6a8);
  addBox(0.05, 0.09, 0.05, x - 0.05, 0.8, z + 0.2, 0x222222);
  addBox(0.27, 0.012, 0.35, x - 0.35, 0.756, z + 0.1, 0x3a2a1c); // clipboard
  const logSheet = new THREE.Mesh(
    new THREE.PlaneGeometry(0.22, 0.28),
    new THREE.MeshStandardMaterial({ map: new THREE.CanvasTexture(drawPaper(document.createElement("canvas"), GUEST_PAPER.paper, GUEST_PAPER.sloppy, GUEST_PAPER.seed)), roughness: 1 })
  );
  logSheet.rotation.set(-Math.PI / 2, 0, 0.05);
  logSheet.position.set(x - 0.35, 0.766, z + 0.1);
  G.add(logSheet);

  // A proper desk lamp: round base, arm, open metal shade, glowing yellow bulb.
  const lx = x + 0.5;
  const lz = z - 0.2;
  const metal = new THREE.MeshStandardMaterial({ color: 0x1d2a22, roughness: 0.5, metalness: 0.4 });
  const lbase = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.1, 0.03, 14), metal);
  lbase.position.set(lx, 0.765, lz);
  const lstem = new THREE.Mesh(new THREE.BoxGeometry(0.025, 0.3, 0.025), metal);
  lstem.position.set(lx, 0.93, lz);
  const larm = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.022, 0.022), metal);
  larm.position.set(lx - 0.09, 1.08, lz);
  const shade = new THREE.Mesh(
    new THREE.CylinderGeometry(0.05, 0.15, 0.14, 14, 1, true),
    new THREE.MeshStandardMaterial({ color: 0x1d2a22, roughness: 0.5, metalness: 0.4, side: THREE.DoubleSide })
  );
  shade.position.set(lx - 0.2, 1.06, lz);
  deskBulbMat = new THREE.MeshBasicMaterial({ color: 0x2a2418 }); // the lamp is dead
  const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.045, 10, 10), deskBulbMat);
  bulb.position.set(lx - 0.2, 1.0, lz);
  [lbase, lstem, larm, shade, bulb].forEach((m) => G.add(m));

  // a small, dim, warm desk lamp: enough to see the desk and the way on from the front door
  deskLamp = new THREE.PointLight(0xffd7a0, 0.55, 8, 2);
  deskLamp.position.set(lx - 0.2, 0.95, lz);
  G.add(deskLamp);

  // RECEPTION plate on the customer-facing side
  const plate = new THREE.Mesh(
    new THREE.PlaneGeometry(0.7, 0.18),
    new THREE.MeshStandardMaterial({ map: makePlateTexture("RECEPTION", "#b89a52", "#2a1f0c"), roughness: 0.4, metalness: 0.5 })
  );
  plate.position.set(x, 0.5, z + 0.305);
  G.add(plate);

  // office chair pushed back behind the desk
  const seatMat = new THREE.MeshStandardMaterial({ color: 0x4a2f26, roughness: 0.9 });
  const chz = z - 0.85;
  const seat = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.08, 0.46), seatMat);
  seat.position.set(x - 0.2, 0.5, chz);
  const back = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.55, 0.07), seatMat);
  back.position.set(x - 0.2, 0.82, chz - 0.22);
  back.rotation.x = -0.12;
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.4, 8), metal);
  pole.position.set(x - 0.2, 0.26, chz);
  [seat, back, pole].forEach((m) => {
    m.rotation.y += 0.35;
    G.add(m);
  });
  for (let i = 0; i < 5; i++) {
    const leg = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.03, 0.04), metal);
    leg.position.set(x - 0.2, 0.05, chz);
    leg.rotation.y = (i * Math.PI * 2) / 5 + 0.35;
    leg.translateX(0.14);
    G.add(leg);
  }
  buildTarget = null;
  worldGroup.add(G);
}

// Staircase filling the back of the stairwell room: steps rise to the ceiling
// where the way up is boarded over.
// A horizontal plane covering cols x depth, with axis-aligned rectangular holes cut out of it.
function addPlaneWithHoles(y, rotX, mat, width, depth, holes) {
  const zs = [0, depth];
  holes.forEach((h) => zs.push(h.z0, h.z1));
  const zlist = [...new Set(zs.filter((z) => z >= 0 && z <= depth))].sort((a, b) => a - b);
  for (let i = 0; i < zlist.length - 1; i++) {
    const za = zlist[i];
    const zb = zlist[i + 1];
    const cuts = holes.filter((h) => h.z0 <= za + 1e-6 && h.z1 >= zb - 1e-6).sort((a, b) => a.x0 - b.x0);
    let x = 0;
    const segs = [];
    cuts.forEach((h) => {
      if (h.x0 > x) segs.push([x, h.x0]);
      x = Math.max(x, h.x1);
    });
    if (x < width) segs.push([x, width]);
    segs.forEach(([xa, xb]) => {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(xb - xa, zb - za), mat);
      m.rotation.x = rotX;
      m.position.set((xa + xb) / 2, y, (za + zb) / 2);
      worldGroup.add(m);
    });
  }
}

// Every staircase: solid steps (or steps cut down below the floor), railings, tall shafts for the ones that climb.
function addStairs() {
  const N = STAIR_STEPS;
  const stone = 0x5a4632; // worn wooden stairs
  STAIRS.forEach((s) => {
    const dz = (s.z1 - s.z0) / N;
    const depth = Math.abs(dz);
    const w = s.x1 - s.x0;
    const cx = (s.x0 + s.x1) / 2;
    const zlo = Math.min(s.z0, s.z1);
    const zhi = Math.max(s.z0, s.z1);
    for (let i = 0; i < N; i++) {
      const zmid = s.z0 + dz * (i + 0.5);
      const top = (s.rise * (i + 1)) / N;
      if (s.rise > 0) addBox(w, top, depth, cx, top / 2, zmid, stone);
      else {
        const bottom = s.rise - 0.1;
        addBox(w, top - bottom, depth, cx, (top + bottom) / 2, zmid, stone);
      }
    }
    // worn steps: a lighter nosing on every tread, and a banister with posts down each side
    for (let i = 0; i < N; i++) {
      const top = (s.rise * (i + 1)) / N;
      const edge = s.z0 + dz * i;
      addBox(w - 0.04, 0.03, 0.14, cx, top + 0.015, edge + (dz < 0 ? -0.07 : 0.07), 0xb09060); // lit tread edge
      addBox(w - 0.04, 0.03, 0.03, cx, top + 0.016, edge + (dz < 0 ? -0.16 : 0.16), 0x140c06); // dark gap before the next riser
    }
    const run = zhi - zlo;
    const len = Math.hypot(run, s.rise);
    [s.x0 + 0.05, s.x1 - 0.05].forEach((rx) => {
      const rail = addBox(0.05, 0.05, len, rx, s.rise / 2 + 0.95, (s.z0 + s.z1) / 2, 0x2a1a10);
      rail.rotation.x = Math.atan2(s.rise, run);
      for (let i = 0; i <= 4; i++) {
        const pz = s.z0 + ((s.z1 - s.z0) * i) / 4;
        const ph = (s.rise * i) / 4;
        addBox(0.04, 0.95, 0.04, rx, ph + 0.48, pz, 0x2a1a10);
      }
    });
    // railings you can't walk through
    addSolid(s.x0 - 0.03, (zlo + zhi) / 2, 0.06, zhi - zlo);
    addSolid(s.x1 + 0.03, (zlo + zhi) / 2, 0.06, zhi - zlo);
    entityBlock.push({ minX: s.x0 - 0.2, maxX: s.x1 + 0.2, minZ: zlo - 0.2, maxZ: zhi + 0.4 });
    if (s.rise < 0) {
      // the shaft below the floor
      const d = -s.rise + 0.1;
      addBox(0.1, d, zhi - zlo + 0.1, s.x0 - 0.05, -d / 2, (zlo + zhi) / 2, 0x1c1c1e);
      addBox(0.1, d, zhi - zlo + 0.1, s.x1 + 0.05, -d / 2, (zlo + zhi) / 2, 0x1c1c1e);
      addBox(w + 0.2, d, 0.1, cx, -d / 2, zlo - 0.05, 0x1c1c1e);
    } else {
      // a walled shaft rising through the ceiling, capped above
      const top = WALL_HEIGHT + s.rise + 0.4;
      addBox(0.1, top, zhi - zlo + 0.1, s.x0 - 0.05, top / 2, (zlo + zhi) / 2, 0x2b2a2c);
      addBox(0.1, top, zhi - zlo + 0.1, s.x1 + 0.05, top / 2, (zlo + zhi) / 2, 0x2b2a2c);
      addBox(w + 0.2, top, 0.1, cx, top / 2, zlo - 0.05, 0x2b2a2c);
      addBox(w + 0.2, top - WALL_HEIGHT, 0.1, cx, (top + WALL_HEIGHT) / 2, zhi + 0.05, 0x2b2a2c);
      const cap = new THREE.Mesh(new THREE.PlaneGeometry(w + 0.2, zhi - zlo + 0.2), new THREE.MeshStandardMaterial({ color: 0x16161e, side: THREE.DoubleSide }));
      cap.rotation.x = Math.PI / 2;
      cap.position.set(cx, top, (zlo + zhi) / 2);
      worldGroup.add(cap);
    }
  });
  // Boards nailed across the top of the cellar stairs, until they're chopped: wide, pale and obvious.
  if (!state.flags.boardsChopped && yawObject.position.x < 21) {
    const zb = 3.45;
    const base = 0; // across the opening at ground level, whatever the steps below are doing
    [0.25, 0.55, 0.85, 1.15, 1.45].forEach((dy, i) => {
      const plank = addBox(2.6, 0.2, 0.06, 18.3, base + dy, zb - (i % 2) * 0.06, i % 2 ? 0x8a6a42 : 0x7a5a38);
      plank.rotation.z = ((i % 3) - 1) * 0.05;
      [17.25, 18.3, 19.35].forEach((nx) => addBox(0.06, 0.06, 0.03, nx, base + dy, zb + 0.04 - (i % 2) * 0.06, 0x2a2a28)); // nails
    });
    [17.15, 19.45].forEach((px) => addBox(0.12, 1.7, 0.12, px, base + 0.85, zb, 0x4a3420)); // posts the boards are nailed to
    addSolid(18.3, zb, 2.5, 0.35);
    // hazard tape crossed over the boards and a hand-painted warning
    [0.5, -0.5].forEach((a) => { const t = addBox(3.1, 0.09, 0.012, 18.3, base + 0.85, zb + 0.09, 0xd2ab18); t.rotation.z = a * 0.6; });
    const sc = document.createElement("canvas"); sc.width = 256; sc.height = 160;
    const sx = sc.getContext("2d");
    sx.fillStyle = "#c9c2a8"; sx.fillRect(0, 0, 256, 160);
    sx.strokeStyle = "#5a1410"; sx.lineWidth = 8; sx.strokeRect(8, 8, 240, 144);
    sx.fillStyle = "#8a1510"; sx.font = "bold 46px 'Courier New',monospace"; sx.textAlign = "center";
    sx.fillText("DO NOT", 128, 62); sx.fillText("GO DOWN", 128, 112);
    sx.globalAlpha = 0.35; for (let i = 0; i < 60; i++) { sx.fillStyle = "#3a2a18"; sx.fillRect(Math.random() * 256, Math.random() * 160, 3, 1 + Math.random() * 6); }
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.31), new THREE.MeshStandardMaterial({ map: new THREE.CanvasTexture(sc), roughness: 0.9 }));
    sign.position.set(18.05, 1.5, zb + 0.1);
    sign.rotation.z = -0.06;
    worldGroup.add(sign);
  }
  // the flight going up, right beside it: the first steps are gone, the rest carries on into the dark
  if (yawObject.position.x < 21) {
    const x0 = 19.85, x1 = 20.95, cx = (x0 + x1) / 2, w = x1 - x0;
    const NS = 12, z0 = 3.9, dz = -0.2208, rise = 2.9;
    for (let i = 0; i < NS; i++) {
      const top = (rise * (i + 1)) / NS;
      const zmid = z0 + dz * (i + 0.5);
      addBox(w, top - 0.05, Math.abs(dz), cx, (top - 0.05) / 2, zmid, 0x1e140d); // dark carcass under the treads
      const rh = rise / NS;
      addBox(w - 0.02, rh, 0.03, cx, top - rh / 2, z0 + dz * i - 0.01 * Math.sign(dz), 0x3f2c1d); // riser
      addBox(w + 0.03, 0.045, Math.abs(dz) + 0.05, cx, top - 0.02, zmid - 0.02, 0x6e4d30); // tread with a lip
      [-0.25, 0.25].forEach((px) => addBox(0.012, 0.005, Math.abs(dz), cx + px, top + 0.004, zmid, 0x2c1d12)); // board seams
    }
    // a closed stringer along the wall side and a skirting board on the open side
    addBox(0.05, 3.3, 3.0, x1 + 0.01, 2.0, 2.4, 0x2a1b12).rotation.x = Math.atan2(2.9, 2.65) * 0;
    addBox(0.04, 0.14, 2.9, x0 - 0.02, 0.07, 2.45, 0x241810);
    // the way up is barricaded with wrecked furniture: a big couch on its end, a toppled dresser, planks and a chair
    const cb = (w_, h_, d_, x_, y_, z_, c_, ry, rz, rx) => { const m = addBox(w_, h_, d_, x_, y_, z_, c_); m.rotation.set(rx || 0, ry || 0, rz || 0); return m; };
    cb(1.0, 0.45, 0.8, 20.4, 0.25, 3.45, 0x4a3a3c, 0.1, 0.0); // couch seat
    cb(1.05, 0.8, 0.22, 20.4, 0.85, 3.05, 0x3e3033, 0.1, 0.0, 0.25); // couch back, tipped against the stairs
    cb(0.2, 0.55, 0.8, 19.95, 0.55, 3.4, 0x3a2c2e, 0.1); // arm
    cb(0.2, 0.55, 0.8, 20.85, 0.5, 3.5, 0x3a2c2e, 0.1); // arm
    cb(0.9, 0.95, 0.5, 20.35, 1.45, 2.55, 0x4a3524, -0.15, 0.2); // dresser wedged on the steps
    cb(0.86, 0.04, 0.46, 20.33, 1.73, 2.5, 0x5a4330, -0.15, 0.2);
    [0.25, 0.65].forEach((dy, i) => cb(0.78, 0.2, 0.03, 20.38 + i * 0.01, 1.2 + dy * 0.7, 2.29, 0x2a1c12, -0.15, 0.2)); // drawer fronts
    cb(0.12, 1.5, 0.05, 20.2, 1.2, 2.0, 0x7a5a38, 0, 0.9); // planks jammed through
    cb(0.12, 1.4, 0.05, 20.6, 1.3, 2.2, 0x6a4a2a, 0, -0.8);
    cb(0.1, 0.9, 0.05, 20.4, 0.6, 3.85, 0x7a5a38, 0.3, 1.1);
    cb(0.45, 0.04, 0.45, 20.7, 0.45, 3.85, 0x4a3a28, 0.6, 0.0, 0.3); // chair seat
    [[-0.17, -0.17], [0.17, -0.17], [-0.17, 0.17], [0.17, 0.17]].forEach(([dx, dz]) => cb(0.04, 0.45, 0.04, 20.7 + dx, 0.62, 3.85 + dz, 0x4a3a28, 0.6, dx * 2, 0.3));
    [[20.2, 3.75, 0.4, 0.12], [20.65, 3.2, 0.3, 0.2]].forEach(([x, z, s_, h], i) => {
      const r = addBox(s_, h, s_ * 0.8, x, h / 2, z, i % 2 ? 0x4a4038 : 0x5a5248);
      r.rotation.y = i * 0.8;
    });
    // banister up the open side and a post at the first surviving step
    const rail = addBox(0.07, 0.06, Math.hypot(1.75, 1.9), x0 + 0.04, 2.9, 2.125, 0x2a1a10);
    rail.rotation.x = Math.atan2(1.9, 1.75);
    for (let i = 3; i <= 12; i++) addBox(0.03, 0.9, 0.03, x0 + 0.04, (rise * i) / NS + 0.46, z0 + dz * i + 0.07, 0x2a1a10); // balusters
    [3, 12].forEach((i) => { // thick newel posts with caps
      addBox(0.11, 1.2, 0.11, x0 + 0.04, (rise * i) / NS + 0.6, z0 + dz * i + 0.07, 0x30200f);
      addBox(0.15, 0.05, 0.15, x0 + 0.04, (rise * i) / NS + 1.22, z0 + dz * i + 0.07, 0x4a331b);
    });
    // you can't walk onto it: solid from the first surviving step to the top, plus the rail
    addSolid(cx, 2.7, w, 2.8);
    addSolid(x0 - 0.05, 2.6, 0.08, 2.9);
    entityBlock.push({ minX: x0 - 0.2, maxX: x1 + 0.2, minZ: 1.0, maxZ: 3.6 });
    // a plain dark hatch where it meets the ceiling
    addBox(w, 0.2, 0.9, cx, 3.0, 1.45, 0x050505);
  }
  // a faint cold glow down in the stairwell pit, so the way down reads as stairs and not a hole
  if (yawObject.position.x < 21) {
    const pit = new THREE.PointLight(0x9fb4c8, 1.1, 5, 2);
    pit.position.set(18.3, -1.0, 2.4);
    pit.intensity = 2.4;
    worldGroup.add(pit);
  }
  // a hanging work lamp in the stairwell, like the STAFF sign: a warm glow so the boards can be seen even with the axe in hand
  if (yawObject.position.x < 21) {
    addBox(0.06, 0.5, 0.06, 20.4, 2.75, 2.7, 0x222222);
    addBox(0.3, 0.1, 0.3, 20.4, 2.45, 2.7, 0x333333);
    const bulbMat = new THREE.MeshBasicMaterial({ color: 0xffe2a8 });
    const bulbM = new THREE.Mesh(new THREE.SphereGeometry(0.09, 10, 10), bulbMat);
    bulbM.position.set(20.4, 2.33, 2.7);
    worldGroup.add(bulbM);
    const wl = new THREE.PointLight(0xffd9a0, 2.2, 8, 2);
    wl.position.set(20.3, 2.3, 2.7);
    worldGroup.add(wl);
    flickerLights.push({ light: wl, base: 2.2, phase: 1.3 });
    // more caged lamps over the flights: brighter, stuttering, so both stairs read even with the axe out
    [[18.3, 2.7, 0.0, 5.5, 0.4], [18.3, 1.5, 0.0, 4.5, 2.9], [20.4, 1.7, 0.0, 4.5, 5.1]].forEach(([lx, lz, , inten, ph], i) => {
      addBox(0.05, 0.3, 0.05, lx, 2.85, lz, 0x222222);
      addBox(0.22, 0.08, 0.22, lx, 2.68, lz, 0x333333);
      const bm = new THREE.MeshBasicMaterial({ color: 0xffe2a8 });
      const bb = new THREE.Mesh(new THREE.SphereGeometry(0.07, 10, 10), bm);
      bb.position.set(lx, 2.6, lz);
      worldGroup.add(bb);
      const L = new THREE.PointLight(0xffd9a0, inten, 9, 2);
      L.position.set(lx, 2.5, lz);
      worldGroup.add(L);
      flickerLights.push({ light: L, base: inten, phase: ph, mat: bm });
    });
  }
  // upstairs: the elevator is the only way back down
  if (levelOf(yawObject.position.x) === 1) {
    addBox(1.1, 2.2, 0.08, 24.5, 1.1, 1.05, 0x8a8f95);
    addBox(0.02, 2.2, 0.09, 24.5, 1.1, 1.05, 0x2a2c2e);
    addBox(1.3, 0.1, 0.1, 24.5, 2.25, 1.06, 0x55585c);
    addBox(0.08, 0.14, 0.03, 25.3, 1.2, 1.05, 0xc8a020);
    const el = new THREE.PointLight(0xc8a020, 0.5, 3, 2);
    el.position.set(24.5, 2.3, 1.6);
    worldGroup.add(el);
  }
  const bulb = new THREE.PointLight(0xaabbaa, 0.35, 5, 2);
  bulb.position.set(18.3, 2.5, 3.9);
  worldGroup.add(bulb);
  // a failing red emergency lamp on the stairwell wall
  const lvl = levelOf(yawObject.position.x);
  if (yawObject.position.x < 21) {
    addBox(0.2, 0.12, 0.1, 18.5, 2.7, 1.2, 0x400808);
    const red = new THREE.PointLight(0xff1a0a, 0.9, 5, 2);
    red.position.set(18.5, 2.5, 1.9);
    worldGroup.add(red);
    flickerLights.push({ light: red, base: 0.9, phase: Math.random() * 9 });
  }
}

// The basement chapter shares its generated surfaces, signage and prop resources across rebuilds.
let basementArt = null;
function drawBasementRouteBoard(canvas) {
  canvas.width = 512; canvas.height = 640;
  const ctx = canvas.getContext("2d"); ctx.fillStyle = "#cec4a4"; ctx.fillRect(0, 0, 512, 640);
  ctx.strokeStyle = "#504b3b"; ctx.lineWidth = 4; ctx.strokeRect(12, 12, 488, 616);
  ctx.fillStyle = "#292f2a"; ctx.textAlign = "center"; ctx.font = 'bold 28px "Courier New", monospace';
  ctx.fillText("BASEMENT / SERVICE ROUTE", 256, 51);
  ctx.font = 'bold 19px "Courier New", monospace'; ctx.fillText("MAIN POWER FIRST. TAKE A LIGHT.", 256, 85);
  const scale = 18, ox = 40, oy = 108;
  for (let r = 0; r < 13; r++) for (let c = 46; c < 70; c++) {
    ctx.fillStyle = MAP[r][c] === 0 ? "#e1d9bf" : "#787969";
    ctx.fillRect(ox + (c - 46) * scale, oy + r * scale, scale - 1, scale - 1);
  }
  const mark = (x, z, text, color) => {
    const px = ox + (x - 46) * scale, py = oy + z * scale;
    ctx.fillStyle = color; ctx.beginPath(); ctx.arc(px, py, 11, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "#fff8dd"; ctx.font = 'bold 18px "Courier New", monospace'; ctx.fillText(text, px, py + 6);
  };
  mark(49.3, 5.3, "E", "#3c6952"); mark(53.2, 1.9, "P", "#705146");
  BASEMENT_ROUTE.steps.forEach(step => mark(step.c + 0.5, step.r + 0.5, String(step.number), "#" + step.color.toString(16).padStart(6, "0")));
  mark(67.5, 3.5, "A", "#76593c");
  ctx.fillStyle = "#292f2a"; ctx.textAlign = "left"; ctx.font = 'bold 19px "Courier New", monospace';
  ["P  MAIN POWER / intake workbench", "   Find 3 removable handles:", "   ground hall + two upstairs rooms", "1  PUMPS        / blue line", "2  HEAT RETURN  / red line", "3  PURGE        / yellow line", "A  ARCHIVE      / John's B key", "E  EXIT         / stairs to lobby"].forEach((line, i) => ctx.fillText(line, 34, 382 + i * 27));
  ctx.font = '16px "Courier New", monospace'; ctx.fillText("Return loop: HEAT > STORES > INTAKE", 34, 613);
  return canvas;
}
function getBasementArt() {
  if (basementArt) return basementArt;
  const surface = (seed, floor) => {
    const size = floor ? 512 : 256, random = seededRng(seed), canvases = Array.from({ length: 3 }, () => {
      const cv = document.createElement("canvas"); cv.width = cv.height = size; return cv;
    });
    const contexts = canvases.map(cv => cv.getContext("2d")), pixels = contexts.map(c => c.createImageData(size, size));
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4, grain = (random() - 0.5) * 18;
      const wet = floor ? Math.max(0, Math.sin(x / 61) * Math.sin(y / 79) - 0.25) : Math.pow(y / size, 4) * 0.7;
      const joint = floor ? (x % 256 < 2 || y % 256 < 2 ? 12 : 0) : (y % 85 < 2 ? 7 : 0);
      const value = (floor ? 78 : 109) + grain - wet * 36 - joint;
      pixels[0].data.set([value * 0.93, value, value * 0.97, 255], i);
      const height = 125 + grain * 0.8 - joint;
      pixels[1].data.set([height, height, height, 255], i);
      const rough = floor ? 239 - wet * 95 : 246 - wet * 12;
      pixels[2].data.set([rough, rough, rough, 255], i);
    }
    const textures = contexts.map((ctx, i) => { ctx.putImageData(pixels[i], 0, 0); const t = configureSurfaceTexture(new THREE.CanvasTexture(canvases[i])); t.colorSpace = i ? THREE.NoColorSpace : THREE.SRGBColorSpace; if (floor) t.wrapS = t.wrapT = THREE.RepeatWrapping; return t; });
    return { map: textures[0], bumpMap: textures[1], roughnessMap: textures[2], bumpScale: floor ? 0.009 : 0.018, roughness: 1 };
  };
  const material = color => new THREE.MeshStandardMaterial({ color, roughness: 0.85, metalness: 0.15 });
  const walls = [919, 1927, 3931].map(seed => new THREE.MeshStandardMaterial(surface(seed, false)));
  const floor = new THREE.MeshStandardMaterial({ ...surface(1277, true), vertexColors: true });
  const positions = [], normals = [], uv = [], colors = [];
  for (let r = 1; r <= 11; r++) for (let c = 47; c <= 68; c++) if (MAP[r][c] === 0) {
    for (const [dx, dz] of [[0, 0], [1, 1], [1, 0], [0, 0], [0, 1], [1, 1]]) {
      positions.push(c + dx, 0.012, r + dz); normals.push(0, 1, 0); uv.push((c + dx) / 4, (r + dz) / 4);
      const tint = c >= 66 ? [0.95, 0.85, 0.73] : r >= 8 && c >= 57 ? [1, 0.89, 0.8] : c >= 56 && c <= 60 && r <= 4 ? [0.8, 0.92, 1] : [0.9, 0.96, 0.93]; colors.push(...tint);
    }
  }
  const floorGeometry = new THREE.BufferGeometry();
  floorGeometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3)); floorGeometry.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  floorGeometry.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2)); floorGeometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  const board = document.createElement("canvas"); drawBasementRouteBoard(board);
  basementArt = { walls, floor, floorGeometry, box: new THREE.BoxGeometry(1, 1, 1), plane: new THREE.PlaneGeometry(1, 1), cylinder: new THREE.CylinderGeometry(1, 1, 1, 16), ring: new THREE.TorusGeometry(1, 0.12, 6, 20), metal: material(0x3c4541), rust: material(0x6b4c36), dark: material(0x202927), trim: material(0x343c38), wood: material(0x44392b), blue: material(0x648dba), red: material(0xbd7043), yellow: material(0xc7ae62), exit: material(0x779880), brass: material(0xa29464), lamp: new THREE.MeshStandardMaterial({ color: 0xe1dcc1, emissive: 0x81785b, emissiveIntensity: 0.8, roughness: 0.8 }), signs: {}, board: new THREE.MeshStandardMaterial({ map: configureSurfaceTexture(new THREE.CanvasTexture(board)), roughness: 1 }) };
  return basementArt;
}
function basementSign(key, title, subtitle, color) {
  const art = getBasementArt();
  if (!art.signs[key]) {
    const cv = document.createElement("canvas"); cv.width = 512; cv.height = 192;
    const c = cv.getContext("2d"); c.fillStyle = "#202b28"; c.fillRect(0, 0, 512, 192);
    c.strokeStyle = color || "#b7bfab"; c.lineWidth = 9; c.strokeRect(7, 7, 498, 178);
    c.fillStyle = "#e1ddc5"; c.textAlign = "center"; c.font = 'bold 39px "Courier New", monospace'; c.fillText(title, 256, 81, 476);
    c.font = '23px "Courier New", monospace'; c.fillText(subtitle, 256, 135, 472);
    art.signs[key] = new THREE.MeshStandardMaterial({ map: configureSurfaceTexture(new THREE.CanvasTexture(cv)), roughness: 1, emissive: 0x020403 });
  }
  return art.signs[key];
}
function addBasementChapter() {
  const art = getBasementArt(), group = new THREE.Group(); worldGroup.add(group);
  const mesh = (geometry, material, x, y, z, sx, sy, sz) => {
    const m = new THREE.Mesh(geometry, material); m.position.set(x, y, z); m.scale.set(sx, sy, sz); group.add(m); return m;
  };
  const box = (x, y, z, w, h, d, material) => mesh(art.box, material, x, y, z, w, h, d);
  const sign = (key, title, subtitle, color, x, y, z, rotation, w = 1.2) => {
    const m = mesh(art.plane, basementSign(key, title, subtitle, color), x, y, z, w, w * 0.375, 1); m.rotation.y = rotation; m.userData.noShadow = true; return m;
  };
  const floor = mesh(art.floorGeometry, art.floor, 0, 0, 0, 1, 1, 1); floor.userData.noShadow = true; floor.receiveShadow = true;
  // Exposed concrete plinths and service rails follow walls, leaving every passage clear.
  for (let r = 1; r < 12; r++) for (let c = 47; c < 69; c++) if (MAP[r][c] === 0) {
    if (MAP[r - 1][c] === 1) box(c + 0.5, 0.15, r + 0.015, 1, 0.3, 0.03, art.trim);
    if (MAP[r + 1][c] === 1) box(c + 0.5, 0.15, r + 0.985, 1, 0.3, 0.03, art.trim);
    if (MAP[r][c - 1] === 1) box(c + 0.015, 0.15, r + 0.5, 0.03, 0.3, 1, art.trim);
    if (MAP[r][c + 1] === 1) box(c + 0.985, 0.15, r + 0.5, 0.03, 0.3, 1, art.trim);
  }
  const stripe = (x0, z0, x1, z1, material) => {
    const m = box((x0 + x1) / 2, 0.02, (z0 + z1) / 2, Math.abs(x1 - x0) || 0.065, 0.008, Math.abs(z1 - z0) || 0.065, material); m.userData.noShadow = true;
  };
  stripe(54.4, 6.65, 64.35, 6.65, art.exit); stripe(58.15, 2.65, 58.15, 6.6, art.blue);
  stripe(57.35, 6.6, 57.35, 11.45, art.red); stripe(57.35, 11.45, 60.5, 11.45, art.red);
  stripe(64.15, 2.5, 64.15, 6.6, art.yellow); stripe(64.2, 3.5, 68.1, 3.5, art.yellow);
  stripe(50.35, 5.5, 50.35, 8.55, art.exit); stripe(50.35, 8.55, 57.3, 8.55, art.exit);
  const pipe = (x, y, z, length, material, axis = "x", radius = 0.065) => {
    const m = mesh(art.cylinder, material, x, y, z, radius, length, radius); if (axis === "x") m.rotation.z = Math.PI / 2; else if (axis === "z") m.rotation.x = Math.PI / 2; return m;
  };
  [art.blue, art.red, art.yellow].forEach((m, i) => pipe(59.4, 2.65 + i * 0.085, 5.3, 10.5, m));
  pipe(58.25, 2.62, 3.9, 3.0, art.blue, "z"); pipe(57.7, 2.62, 9.2, 5.5, art.red, "z"); pipe(64.3, 2.62, 3.5, 4, art.yellow, "z");
  [55.0, 59.5, 63.5].forEach(x => { box(x, 2.87, 5.6, 0.08, 0.26, 0.9, art.metal); box(x, 2.73, 5.6, 0.08, 0.06, 0.9, art.rust); });
  // Leave a full walkable cell between the intake and the direct service route.
  const boilerX = 53.5, boilerZ = 3.75;
  mesh(art.cylinder, art.rust, boilerX, 0.9, boilerZ, 0.56, 1.7, 0.56);
  pipe(boilerX, 2.25, boilerZ, 1.0, art.dark, "y", 0.15);
  [0.27, 0.9, 1.53].forEach(y => { const ring = mesh(art.ring, art.metal, boilerX, y, boilerZ, 0.57, 0.57, 0.57); ring.rotation.x = Math.PI / 2; });
  box(boilerX, 0.65, boilerZ + 0.57, 0.48, 0.35, 0.04, art.dark);
  for (let i = 0; i < 5; i++) box(boilerX - 0.18 + i * 0.09, 0.65, boilerZ + 0.6, 0.025, 0.3, 0.02, art.brass);
  addSolid(boilerX, boilerZ, 1.2, 1.2);
  [56.7, 60.2].forEach(x => {
    mesh(art.cylinder, art.metal, x, 0.7, 2.85, 0.26, 1.25, 0.26); const ring = mesh(art.ring, art.blue, x, 1.15, 3.12, 0.19, 0.19, 0.19); ring.rotation.z = Math.PI / 4;
    pipe(x, 1.65, 2.85, 1.0, art.blue, "y", 0.08); addSolid(x, 2.85, 0.65, 0.65);
  });
  [62.1, 63.1].forEach(x => { mesh(art.cylinder, art.rust, x, 0.68, 10.25, 0.3, 1.3, 0.3); pipe(x, 1.85, 10.25, 1.0, art.red, "y", 0.09); addSolid(x, 10.25, 0.76, 0.76); });
  [0.55, 1.15, 1.75].forEach(y => box(47.45, y, 9.4, 0.65, 0.06, 1.8, art.wood));
  [8.55, 10.25].forEach(z => box(47.45, 0.9, z, 0.65, 1.8, 0.06, art.rust)); addSolid(47.45, 9.4, 0.8, 1.8);
  box(64.91, 1.95, 1.35, 0.16, 0.9, 0.78, art.metal);
  for (let i = 0; i < 5; i++) box(64.8, 1.65 + i * 0.14, 1.35, 0.03, 0.04, 0.65, art.dark);
  // Original breaker interaction stays beside the entrance, with a readable dedicated landmark.
  box(53.2, 1.55, 1.08, 0.6, 0.75, 0.12, art.metal); box(53.2, 1.55, 1.15, 0.5, 0.65, 0.02, art.dark);
  box(53.2, 1.7, 1.18, 0.05, 0.22, 0.05, state.flags.powerOn ? art.exit : art.red);
  sign("power", "MAIN POWER", "START HERE / INTAKE", "#b59a73", 53.2, 2.25, 1.025, 0, 1.5);
  const board = mesh(art.plane, art.board, 49.25, 1.65, 1.025, 1.1, 1.375, 1); board.userData.noShadow = true;
  BASEMENT_ROUTE.steps.forEach(step => { const p = wallSpot(step.c, step.r, step.side, 0.025); sign("station" + step.number, step.number + " " + step.name, "FIT HANDLE / THEN PULL", "#" + step.color.toString(16), p.x, 2.13, p.z, p.ry, 1.1); });
  sign("pumps", "1 PUMPS", "BLUE LINE / NORTH", "#648dba", 56.5, 2.15, 5.025, 0);
  sign("heat", "2 HEAT RETURN", "RED LINE / STORES LOOP", "#bd7043", 60.0, 2.15, 6.975, Math.PI, 1.65);
  sign("purge", "3 PURGE", "YELLOW LINE / ARCHIVE", "#c7ae62", 63.0, 2.15, 5.025, 0, 1.3);
  sign("archive", "ARCHIVE", "SERVICE ORDER: 1 > 2 > 3", "#c7ae62", 65.4, 2.35, 3.5, -Math.PI / 2, 1.0);
  sign("exitSpine", "< EXIT / STAIRS", "INTAKE VIA SERVICE WALK", "#86a18b", 61.7, 1.9, 5.025, 0, 1.65);
  sign("walkShortcut", "< SERVICE WALK", "DIRECT TO PUMPS / HEAT", "#648dba", 53.2, 2.06, 5.975, Math.PI, 1.35);
  sign("storesDetour", "STORES LOOP", "COVERED ROUTE TO HEAT", "#86a18b", 49.25, 2.12, 5.975, Math.PI, 1.45);
  box(SERVICE_BELL.x, 1.24, 5.92, 0.28, 0.32, 0.12, art.metal);
  box(SERVICE_BELL.x, 1.25, 5.84, 0.09, 0.08, 0.05, art.yellow);
  sign("bellSwitch", "INTAKE BELL", "DELAYED RING", "#c7ae62", SERVICE_BELL.x, 1.66, 5.975, Math.PI, 0.9);
  mesh(art.cylinder, art.brass, SERVICE_BELL.soundX, 2.48, SERVICE_BELL.soundZ, 0.16, 0.22, 0.16);
  box(SERVICE_BELL.soundX, 2.76, SERVICE_BELL.soundZ, 0.05, 0.35, 0.05, art.metal);
  sign("exitStore", "EXIT / INTAKE", "NORTH VIA STORES", "#86a18b", 49.5, 2.1, 11.975, Math.PI, 1.5);
  sign("exitStair", "EXIT / STAIRS", "BACK TO LOBBY", "#86a18b", 48.0, 2.6, 5.95, Math.PI, 1.1);
  // The final recording and key share a work surface, so the revelation precedes the return trip.
  box(67.5, 0.78, 2.2, 1.25, 0.16, 0.65, art.wood); [66.98, 68.02].forEach(x => box(x, 0.36, 2.2, 0.1, 0.72, 0.5, art.dark)); addSolid(67.5, 2.2, 1.25, 0.65);
  box(68.25, 0.32, 4.4, 0.5, 0.08, 0.5, art.wood); box(68.25, 0.68, 4.6, 0.5, 0.7, 0.08, art.wood); addSolid(68.25, 4.4, 0.6, 0.6);
  const light = (x, z, color, intensity, range) => {
    box(x, 2.72, z, 0.48, 0.08, 0.24, art.metal);
    box(x, 2.67, z, 0.4, 0.015, 0.18, art.lamp);
    const bulb = new THREE.PointLight(color, intensity, range, 2); bulb.position.set(x, 2.5, z); group.add(bulb);
  };
  light(51.0, 3.2, 0xb3c4b8, 3.2, 6); light(51.0, 9.2, 0x809c91, 2.0, 5);
  light(58.5, 3.0, 0x8cb9dc, 3.6, 5); light(60.5, 9.8, 0xffb068, 4.6, 6);
  light(63.8, 4.0, 0xc1ce91, 2.4, 5); light(67.5, 3.4, 0xe7c697, 2.8, 4);
  group.traverse(o => { o.userData.basementChapter = true; });
}

// The basement: a connected intake, service loop and archive, with named maintenance landmarks.
function addBasementDecor() {
  if (yawObject.position.z >= 13) return;
  addBasementChapter();
  addCellarMaze();
}


// A door-looking panel stuck to the lobby side of a wall (nothing behind it).
function addFixture(f) {
  const frame = new THREE.Mesh(
    new THREE.BoxGeometry(f.width + 0.12, 2.7, 0.05),
    new THREE.MeshStandardMaterial({ color: 0x1a1a1c, roughness: 0.8 })
  );
  frame.position.set(f.x, 1.35, f.y + 0.025);
  if (f.style === "elevator") {
    // open frame, so you can see into the cab through the gap in the doors
    [[f.x - f.width / 2 - 0.03, 1.35, 0.06, 2.7], [f.x + f.width / 2 + 0.03, 1.35, 0.06, 2.7], [f.x, 2.63, f.width + 0.12, 0.15]].forEach(([x, y, w, h]) =>
      addBox(w, h, 0.05, x, y, f.y + 0.025, 0x1a1a1c)
    );
  } else {
    worldGroup.add(frame);
  }
  if (!fixtureTextures[f.id]) {
    fixtureTextures[f.id] = makeThreeTexture(createStyledDoorTexture(f.style, f.plate, f.baseColor));
  }
  const panel = new THREE.Mesh(
    new THREE.PlaneGeometry(f.width, 2.55),
    new THREE.MeshStandardMaterial({ map: fixtureTextures[f.id], roughness: 0.6, metalness: f.style === "elevator" ? 0.3 : 0 })
  );
  if (f.style === "elevator") {
    addElevatorCab(f);
    [-1, 1].forEach((side) => {
      const tex = fixtureTextures[f.id].clone();
      tex.needsUpdate = true;
      tex.repeat.set(0.5, 1);
      tex.offset.set(side < 0 ? 0 : 0.5, 0);
      const half = new THREE.Mesh(
        new THREE.PlaneGeometry(f.width / 2, 2.55),
        new THREE.MeshStandardMaterial({ map: tex, roughness: 0.6, metalness: 0.3 })
      );
      half.userData = { baseX: f.x + (side * f.width) / 4, side };
      half.position.set(half.userData.baseX, 1.275, f.y + 0.052);
      worldGroup.add(half);
      elevPanels.push(half);
    });
    setElevatorOpen(state.flags.elevatorStuck ? 1 : 0);
  } else {
    panel.position.set(f.x, 1.275, f.y + 0.052);
    worldGroup.add(panel);
  }
  if (f.style === "elevator") {
    const lamp = new THREE.Mesh(
      new THREE.BoxGeometry(0.3, 0.07, 0.03),
      new THREE.MeshBasicMaterial({ color: 0x5a3810 })
    );
    lamp.position.set(f.x, 2.82, f.y + 0.05);
    worldGroup.add(lamp);
    const plate = addBox(0.11, 0.2, 0.03, f.x + 0.72, 1.1, f.y + 0.03, 0x25272a);
    const btn = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.04, 0.02), new THREE.MeshBasicMaterial({ color: 0x5a3810 }));
    btn.position.set(f.x + 0.72, 1.1, f.y + 0.05);
    worldGroup.add(btn);
  }
}

let buildTarget = null; // when set, addBox/addKeyModel put meshes here instead of the world
function addBox(w, h, d, x, y, z, color) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshStandardMaterial({ color, roughness: 1 }));
  m.position.set(x, y, z);
  (buildTarget || worldGroup).add(m);
  return m;
}


function addSofa(x, z) {
  addSolid(x, z, 2.0, 0.85);
  addBox(1.8, 0.4, 0.8, x, 0.2, z, 0x2b2220);
  addBox(1.8, 0.55, 0.2, x, 0.65, z + 0.35, 0x251d1b);
  addBox(0.2, 0.55, 0.8, x - 0.9, 0.45, z, 0x251d1b);
  addBox(0.2, 0.55, 0.8, x + 0.9, 0.45, z, 0x251d1b);
}

function addPlant(x, z) {
  addSolid(x, z, 0.4, 0.4);
  addBox(0.35, 0.4, 0.35, x, 0.2, z, 0x2a2018);
  const leaves = new THREE.Mesh(
    new THREE.SphereGeometry(0.3, 8, 8),
    new THREE.MeshStandardMaterial({ color: 0x1d3320, roughness: 1 })
  );
  leaves.position.set(x, 0.75, z);
  worldGroup.add(leaves);
}

function addRunner(cx, cz, length, width) {
  const m = new THREE.Mesh(
    new THREE.PlaneGeometry(length, width),
    new THREE.MeshStandardMaterial({ color: 0x3a1414, roughness: 1 })
  );
  m.rotation.x = -Math.PI / 2;
  m.position.set(cx, 0.012, cz);
  worldGroup.add(m);
}

function addTable(x, z) {
  addSolid(x, z, 0.9, 0.6);
  addBox(0.9, 0.75, 0.6, x, 0.375, z, 0x2e2419);
}

function addChair(x, z) {
  addSolid(x, z, 0.45, 0.45);
  addBox(0.42, 0.45, 0.42, x, 0.225, z, 0x241c15);
  addBox(0.42, 0.45, 0.06, x, 0.68, z + 0.18, 0x241c15);
}

// A plain, unmade bed in John's room.
function addBed(x, z) {
  addSolid(x, z, 1.7, 0.9);
  const wood = 0x2a2320;
  [[-0.8, -0.4], [0.8, -0.4], [-0.8, 0.4], [0.8, 0.4]].forEach(([dx, dz]) => addBox(0.07, 0.34, 0.07, x + dx, 0.17, z + dz, wood));
  addBox(1.7, 0.08, 0.9, x, 0.38, z, wood); // raised, so there's room underneath
  addBox(1.6, 0.12, 0.8, x, 0.48, z, 0x59544a);
}

function addMarkerSprite(x, y, colorHex, scale, height) {
  const mat = new THREE.SpriteMaterial({ map: makeColorTexture(colorHex) });
  const sprite = new THREE.Sprite(mat);
  sprite.userData.disposeMaterial = true;
  sprite.scale.set(scale, scale, 1);
  sprite.position.set(x, height !== undefined ? height : EYE_HEIGHT * 0.55, y);
  worldGroup.add(sprite);
}

// ---- collision + movement ---------------------------------------------------

function isWall(x, y) {
  const col = Math.floor(x);
  const row = Math.floor(y);
  if (row < 0 || row >= MAP.length || col < 0 || col >= MAP[0].length) return true;
  // The front door's cell is solid until it's been opened — this always
  // takes precedence over the map's own value there.
  const door = doorAtCell(col, row);
  if (door) return !isDoorOpen(door);
  if (BLOCKED_CELLS.some(([bc, br]) => bc === col && br === row)) return true;
  if (state.flags.finale && finale?.gateLeft > 0 && Math.abs(x - FINALE.gateX) < 0.16 && y >= 14 && y < 19) return true;
  if (!state.flags.gateOpen && col === CELLAR.gate.c && row === CELLAR.gate.r) return true;
  for (const s of solids) if (x > s.minX && x < s.maxX && y > s.minZ && y < s.maxZ) return true;
  return MAP[row][col] !== 0;
}

const _forward = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);

// ---- walking: smooth acceleration, a real stride (head bob + footsteps in time), sprint, solid collision ----
const WALK_ACCEL = 11; // how quickly you reach full speed / stop
const SPRINT_MULT = 1.6;
let moveVX = 0;
let moveVZ = 0;
let bobPhase = 0, leanZ = 0;
let bobAmp = 0;
let sprintK = 0, sprintRun = 0;
let sprintTime = 0, bedTick = 0;
let walkedDist = 0;
let breathT = 0;
function canStand(x, z) {
  const r = PLAYER_RADIUS;
  return !(isWall(x - r, z - r) || isWall(x + r, z - r) || isWall(x - r, z + r) || isWall(x + r, z + r) || isWall(x, z - r) || isWall(x, z + r) || isWall(x - r, z) || isWall(x + r, z));
}
function tryMovePlayer(dt) {
  if (state.phase !== "explore" || state.activeNpc || state.flags.tut === "open" || state.transition || state.hiding || state.flags.capturePhase === "bound") {
    moveVX = moveVZ = 0;
    return; // frozen mid-dialogue, or tucked into a locker
  }
  state.crouch = state.phase === "explore" && (keys.has("c") || padCrouch);

  let forwardInput = 0;
  if (keys.has("w") || keys.has("arrowup")) forwardInput += 1;
  if (keys.has("s") || keys.has("arrowdown")) forwardInput -= 1;
  let strafeInput = 0;
  if (keys.has("d")) strafeInput += 1;
  if (keys.has("a")) strafeInput -= 1;
  forwardInput = Math.max(-1, Math.min(1, forwardInput + padMoveY));
  strafeInput = Math.max(-1, Math.min(1, strafeInput + padMoveX));
  if (keys.has("arrowleft")) yawObject.rotation.y += 1.6 * dt;
  if (keys.has("arrowright")) yawObject.rotation.y -= 1.6 * dt;

  camera.getWorldDirection(_forward);
  _forward.y = 0;
  _forward.normalize();
  _right.crossVectors(_forward, _up).normalize();

  // wanted velocity: diagonals aren't faster, backing up and strafing are slower, sprint only goes forward
  let wx = _forward.x * forwardInput + _right.x * strafeInput;
  let wz = _forward.z * forwardInput + _right.z * strafeInput;
  const wl = Math.hypot(wx, wz);
  const wantSprint = (keys.has("shift") || padSprint) && forwardInput > 0 && state.crouch !== true && wl > 0 && !exhausted;
  sprintK += ((wantSprint ? 1 : 0) - sprintK) * Math.min(1, dt * 6);
  // sprinting costs breath: run out and you're winded and can't run until you've recovered
  if (sprintK > 0.3 && wl > 0) { stamina = Math.max(0, stamina - dt * 0.2); staminaDelay = 0.9; }
  else { staminaDelay -= dt; if (staminaDelay <= 0) stamina = Math.min(1, stamina + dt * 0.16); }
  if (stamina <= 0 && !exhausted) { exhausted = true; playVoice("pant", 0.9, 1); }
  if (exhausted && stamina > 0.35) exhausted = false;
  let spd = MOVE_SPEED * (1 - 0.55 * crouchK) * (1 + (SPRINT_MULT - 1) * sprintK);
  if (forwardInput < 0) spd *= 0.7;
  else if (forwardInput === 0) spd *= 0.85;
  if (wl > 0) { wx = (wx / wl) * spd; wz = (wz / wl) * spd; }
  const k = Math.min(1, dt * WALK_ACCEL);
  moveVX += (wx - moveVX) * k;
  moveVZ += (wz - moveVZ) * k;
  if (Math.hypot(moveVX, moveVZ) < 0.02 && wl === 0) moveVX = moveVZ = 0;

  const p = yawObject.position;
  const stuck = !canStand(p.x, p.z); // spawned tight against something: let the player walk out
  const nx = p.x + moveVX * dt;
  const nz = p.z + moveVZ * dt;
  let moved = 0;
  if (stuck || canStand(nx, p.z)) { moved += Math.abs(nx - p.x); p.x = nx; } else moveVX = 0;
  if (stuck || canStand(p.x, nz)) { moved += Math.abs(nz - p.z); p.z = nz; } else moveVZ = 0;

  // stride: the camera sways in time with the footfalls
  const speedNow = Math.hypot(moveVX, moveVZ);
  walkedDist += moved;
  const prevStep = Math.floor(bobPhase / Math.PI);
  bobPhase += dt * speedNow * 3.0;
  if (Math.floor(bobPhase / Math.PI) !== prevStep && speedNow > 0.4) playFootstep(isOutside() || crouchK > 0.5);
  if (sprintK > 0.5) sprintRun += dt;
  else if (sprintRun > 0) { if (sprintRun > 1.5) { playVoice("pant", 0.65, 1); afterGameplay(() => playVoice("pant", 0.4, 1), 1100); } sprintRun = 0; } // winded after a run
  if (sprintK > 0.9) { sprintTime += dt; if (sprintTime > 3.5) { sprintTime = 0; playVoice("pant", 0.5, 6); } } else sprintTime = Math.max(0, sprintTime - dt);
  bedTick += dt; if (bedTick > 1) { bedTick = 0; updateBed(); }
  const wantAmp = Math.min(1, speedNow / MOVE_SPEED) * (1 + 0.45 * sprintK) * (1 - 0.5 * crouchK);
  bobAmp += (wantAmp - bobAmp) * Math.min(1, dt * 8);
  breathT += dt;
  camera.position.y = Math.sin(bobPhase * 2) * 0.032 * bobAmp + Math.sin(breathT * 1.3) * 0.004;
  camera.position.x = Math.sin(bobPhase) * 0.022 * bobAmp;
  const lat = moveVX * Math.cos(yawObject.rotation.y) - moveVZ * Math.sin(yawObject.rotation.y); // sideways speed
  leanZ += ((-lat / MOVE_SPEED) * 0.022 - leanZ) * Math.min(1, dt * 7);
  camera.rotation.z = Math.sin(bobPhase) * 0.005 * bobAmp + leanZ; // a slight lean into a sidestep
  const fov = 75 + 6 * sprintK;
  if (Math.abs(camera.fov - fov) > 0.05) {
    camera.fov = fov;
    camera.updateProjectionMatrix();
  }
}

function checkJohnRoom() {
  if (state.flags.enteredJohnRoom) return;
  const p = yawObject.position;
  if (p.x > JOHN_ROOM.minX && p.x < JOHN_ROOM.maxX && p.z > JOHN_ROOM.minY && p.z < JOHN_ROOM.maxY) {
    state.flags.enteredJohnRoom = true;
    say("His coat is gone. So are his boots.", 2600);
  }
}

const doorVel = {};
var doorFastUntil = {}; // a door that is slammed shut swings fast, once
function updateDoorAnimation(dt) {
  if (doorPress && !validDoorPress()) doorPress = null;
  if (doorPress) {
    doorPress.time += dt;
    const forward = keys.has("w") || keys.has("arrowup") || padMoveY > 0.55;
    if (doorPress.time >= 0.25 && forward && !doorPress.forward) {
      const target = doorPress.target;
      doorPress = null;
      handleInteract(target);
    } else doorPress.forward = forward;
  }
  doorList().forEach((door) => {
    const pivot = doorPivots[door.id];
    if (!pivot) return;
    const fullAngle = door.openAngle ?? DOOR_OPEN_ANGLE;
    const peeking = doorPress?.target.id === door.id && doorPress.time >= 0.25;
    const target = isDoorOpen(door) ? fullAngle : peeking ? fullAngle * 0.46 : 0;
    const frameYaw = door.frameYaw || 0;
    let cur = pivot.rotation.y - frameYaw, v = doorVel[door.id] || 0;
    if (Math.abs(target - cur) < 0.002 && Math.abs(v) < 0.02) { pivot.rotation.y = frameYaw + target; doorVel[door.id] = 0; return; }
    // critically damped: the leaf is slow to start, gathers weight, then eases into its stop. Heavier doors (lower creak) swing slower.
    const closing = target === 0, slammed = closing && (doorFastUntil[door.id] || 0) > gameplayMs;
    const w = 6.5 * (door.creak || 1) * (closing ? (slammed ? 2.4 : 0.6) : 1), n = Math.max(1, Math.ceil(dt / 0.016)), h = dt / n; // you ease a door shut, slower than you swing it open
    const lo = Math.min(0, fullAngle), hi = Math.max(0, fullAngle);
    for (let i = 0; i < n; i++) { v += (w * w * (target - cur) - 2 * w * v) * h; cur += v * h; if (cur < lo || cur > hi) { cur = Math.max(lo, Math.min(hi, cur)); v = 0; } }
    pivot.rotation.y = frameYaw + cur; doorVel[door.id] = v;
  });
}

// k = 0 closed, 1 = as far as the doors get before they jam (the right leaf jams crooked)
// The cab sits inside the wall block behind the doors, so you can see it through the gap — but the block stays solid.
function addElevatorCab(f) {
  const cx = f.x;
  const oz = f.y - 8.0; // the cab sits behind the lobby wall, wherever that wall is
  const steel = 0x80858a;
  // back wall: steel on the cab side, plain wall facing the hallway
  const wallM = new THREE.MeshStandardMaterial({ map: interiorWallTexture, roughness: 0.95 });
  const steelM = new THREE.MeshStandardMaterial({ color: steel, roughness: 0.5, metalness: 0.3 });
  const back = new THREE.Mesh(new THREE.BoxGeometry(1, 3, 0.08), [wallM, wallM, wallM, wallM, steelM, wallM]);
  back.position.set(Math.floor(cx) + 0.5, 1.5, 7.04 + oz);
  worldGroup.add(back);
  addBox(0.03, 2.6, 0.9, cx - 0.49, 1.3, 7.5 + oz, 0x6f7479); // sides
  addBox(0.03, 2.6, 0.9, cx + 0.49, 1.3, 7.5 + oz, 0x6f7479);
  addBox(0.95, 0.02, 0.9, cx, 0.01, 7.5 + oz, 0x3a3a3c); // floor
  addBox(0.95, 0.04, 0.9, cx, 2.62, 7.5 + oz, 0x9a9ea2); // cab ceiling
  addBox(1, 0.38, 1, Math.floor(cx) + 0.5, 2.81, 7.5 + oz, 0x3a3d3f); // wall above the cab
  addBox(0.8, 0.03, 0.03, cx, 1.0, 7.07 + oz, 0xb8963a); // handrail
  addBox(0.02, 0.35, 0.1, cx + 0.465, 1.1, 7.7 + oz, 0x25272a); // button panel
  addBox(0.02, 0.05, 0.05, cx + 0.455, 1.18, 7.7 + oz, 0x7a2a22);
  elevLightMat = new THREE.MeshBasicMaterial({ color: 0xe8f2e0 });
  const panel = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.02, 0.5), elevLightMat);
  panel.position.set(cx, 2.59, 7.5 + oz);
  worldGroup.add(panel);
  elevLight = new THREE.PointLight(0xe0eedd, 0, 5, 2);
  elevLight.position.set(cx, 2.3, 7.55 + oz);
  worldGroup.add(elevLight);
}

// The cab light only comes on once the power is on and the doors have been called, and it stutters.
function updateElevatorLight(dt) {
  if (!elevLight) return;
  const on = state.flags.elevatorStuck || elevAnim !== null;
  if (!on) {
    elevLight.intensity = 0;
    elevLightMat.color.setRGB(0.05, 0.05, 0.05);
    return;
  }
  elevLightTimer -= dt;
  if (elevLightTimer > 0) return;
  const r = Math.random();
  const level = r < 0.4 ? 1 : r < 0.7 ? 0.35 + Math.random() * 0.4 : r < 0.88 ? 0.08 : 0;
  elevLightTimer = 0.04 + Math.random() * 0.18;
  elevLight.intensity = 7 * 1.1 * level;
  const c = 0.1 + 0.9 * level;
  elevLightMat.color.setRGB(c * 0.91, c * 0.95, c * 0.88);
}

function setElevatorOpen(k) {
  elevPanels.forEach((m) => {
    const open = m.userData.side < 0 ? 0.22 : 0.17;
    m.position.x = m.userData.baseX + m.userData.side * open * k;
    m.rotation.z = m.userData.side > 0 ? 0.025 * k : 0;
  });
}

function playDing() {
  if (!audioReady()) return;
  const t = audioCtx.currentTime;
  const o = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  o.type = "sine";
  o.frequency.value = 880;
  g.gain.setValueAtTime(0.12, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 1.2);
  o.connect(g).connect(audioCtx.destination);
  o.start(t);
  o.stop(t + 1.3);
}

function updateElevator(dt) {
  if (elevAnim === null) return;
  elevAnim += dt;
  const k = Math.min(1, elevAnim / 1.2);
  setElevatorOpen(k * k * (3 - 2 * k));
  if (elevAnim >= 1.3) {
    elevAnim = null;
    setElevatorOpen(1);
    // step inside, press the button, ride up, doors open on the second floor
    playElevatorRide({ from: "1", to: "2" }, () => startTransition({ x: 24.5, y: 3.3, yaw: Math.PI }));
  }
}

// The ride: you are inside, a hand presses the button, the doors close, the car shakes upward, the doors open.
// Two floors only (1 and 2); the keyhole is for the cellar key.
function playElevatorRide(opt, done) {
  const prevPhase = state.phase;
  state.phase = "elevride";
  keys.clear();
  const wrap = document.createElement("div");
  wrap.style.cssText = "position:fixed;inset:0;z-index:9000;background:#000";
  const cv = document.createElement("canvas");
  cv.width = 1280; cv.height = 720;
  cv.style.cssText = "width:100%;height:100%;object-fit:cover;display:block";
  wrap.appendChild(cv);
  document.body.appendChild(wrap);
  const c = cv.getContext("2d");
  const down = opt.to === "B";
  const labels = down ? ["2", "1", "B"] : ["2", "1"];
  const BTN = { "2": [980, 330], "1": [980, 410], B: [980, 495] };
  const ease = (x) => { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); };
  const seg = (t, a, b) => ease((t - a) / (b - a));
  const T0 = performance.now();
  let pressed = false, chimed = false, rumbled = false, slid1 = false, slid2 = false;
  const rumble = () => {
    if (!audioReady()) return;
    const t = audioCtx.currentTime;
    const n = audioCtx.createBufferSource(), lp = audioCtx.createBiquadFilter(), gn = audioCtx.createGain();
    n.buffer = noiseBuf; n.loop = true; lp.type = "lowpass"; lp.frequency.value = 110;
    gn.gain.setValueAtTime(0.0001, t); gn.gain.linearRampToValueAtTime(0.3, t + 0.5);
    gn.gain.setValueAtTime(0.3, t + 2.6); gn.gain.exponentialRampToValueAtTime(0.0001, t + 3.4);
    n.connect(lp).connect(gn).connect(audioCtx.destination); n.start(t); n.stop(t + 3.5);
  };
  const slide = () => {
    if (!audioReady()) return;
    const t = audioCtx.currentTime;
    const n = audioCtx.createBufferSource(), bp = audioCtx.createBiquadFilter(), gn = audioCtx.createGain();
    n.buffer = noiseBuf; n.loop = true; bp.type = "bandpass"; bp.Q.value = 1.2;
    bp.frequency.setValueAtTime(500, t); bp.frequency.linearRampToValueAtTime(900, t + 1.0);
    gn.gain.setValueAtTime(0.0001, t); gn.gain.linearRampToValueAtTime(0.1, t + 0.15); gn.gain.exponentialRampToValueAtTime(0.0001, t + 1.2);
    n.connect(bp).connect(gn).connect(audioCtx.destination); n.start(t); n.stop(t + 1.3);
  };
  const frame = () => {
    const t = (performance.now() - T0) / 1000;
    const TOTAL = 8.2;
    // timeline
    const closeK = seg(t, 2.6, 3.8); // doors closing
    const openK = seg(t, 6.3, 7.5); // doors opening again
    const o = t < 5 ? closeK : 1 - openK; // 0 = open, 1 = shut
    const moving = t > 3.9 && t < 6.1;
    if (t > 2.2 && !pressed) { pressed = true; playClick(); }
    if (t > 2.6 && !slid1) { slid1 = true; slide(); }
    if (t > 3.9 && !rumbled) { rumbled = true; rumble(); }
    if (t > 6.2 && !chimed) { chimed = true; playDing(); }
    if (t > 6.3 && !slid2) { slid2 = true; slide(); }
    // light flickers harder while it moves, with one dead beat
    let light = 0.85 + Math.random() * 0.15;
    if (moving) light *= Math.random() < 0.18 ? 0.25 : 1;
    if (t > 5.0 && t < 5.35) light = 0.03;
    const sx = moving ? (Math.random() - 0.5) * 7 : 0, sy = moving ? (Math.random() - 0.5) * 7 : 0;
    c.save();
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.fillStyle = "#000"; c.fillRect(0, 0, 1280, 720);
    c.translate(sx, sy);
    // walls: dull steel with seams
    const wall = c.createLinearGradient(0, 0, 1280, 0);
    wall.addColorStop(0, "#1a1c1e"); wall.addColorStop(0.5, "#2c2f32"); wall.addColorStop(1, "#1a1c1e");
    c.fillStyle = wall; c.fillRect(-20, -20, 1320, 760);
    c.strokeStyle = "rgba(0,0,0,0.5)"; c.lineWidth = 3;
    [60, 200, 880, 1060, 1200].forEach((x) => { c.beginPath(); c.moveTo(x, 0); c.lineTo(x, 720); c.stroke(); });
    // handrail
    c.fillStyle = "#6a6d70"; c.fillRect(0, 470, 330, 10);
    // doors: gap behind them, then two panels
    const gap = c.createLinearGradient(0, 120, 0, 720);
    if (down || t < 5) { gap.addColorStop(0, "#050505"); gap.addColorStop(1, "#0b0a0a"); }
    else { gap.addColorStop(0, "#07090f"); gap.addColorStop(0.7, "#10152a"); gap.addColorStop(1, "#0a0c18"); }
    c.fillStyle = gap; c.fillRect(330, 120, 470, 600);
    const panel = (x0, x1) => {
      const gp = c.createLinearGradient(x0, 0, x1, 0);
      gp.addColorStop(0, "#5d6166"); gp.addColorStop(0.5, "#7a7f84"); gp.addColorStop(1, "#555a5e");
      c.fillStyle = gp; c.fillRect(x0, 120, x1 - x0, 600);
      c.strokeStyle = "rgba(0,0,0,0.45)"; c.strokeRect(x0, 120, x1 - x0, 600);
    };
    panel(330 - 235 * (1 - o), 330 + 235 * o);
    panel(800 - 235 * o, 800 + 235 * (1 - o));
    c.fillStyle = "#222"; c.fillRect(325, 100, 480, 22); // lintel
    // floor indicator above the doors
    c.fillStyle = "#050505"; c.fillRect(530, 52, 80, 40);
    const shown = t < 4.6 ? "1" : down ? (t < 5.6 ? "1" : "B") : "2";
    c.fillStyle = t > 6.2 || t < 4.6 ? "#d13a1a" : "#7a2412";
    c.font = "bold 30px Courier New"; c.textAlign = "center"; c.fillText(down && t > 5.6 ? "B" : shown, 570, 84);
    // the button panel
    c.fillStyle = "#34383b"; c.fillRect(900, 250, 160, down ? 300 : 230);
    c.strokeStyle = "#111"; c.lineWidth = 4; c.strokeRect(900, 250, 160, down ? 300 : 230);
    labels.forEach((l) => {
      const [bx, by] = BTN[l];
      const lit = pressed && l === opt.to;
      c.beginPath(); c.arc(bx, by, 27, 0, 7);
      c.fillStyle = lit ? "#ffb347" : "#1d1f21"; c.fill();
      c.strokeStyle = lit ? "#ffe0a0" : "#6a6d70"; c.lineWidth = 4; c.stroke();
      if (lit) { const gl = c.createRadialGradient(bx, by, 5, bx, by, 70); gl.addColorStop(0, "rgba(255,180,70,0.45)"); gl.addColorStop(1, "rgba(255,180,70,0)"); c.fillStyle = gl; c.fillRect(bx - 80, by - 80, 160, 160); }
      c.fillStyle = lit ? "#2a1400" : "#c9c4b4"; c.font = "bold 26px Courier New"; c.textAlign = "center";
      c.fillText(l === "B" ? "B" : l, bx, by + 9);
    });
    // a hand reaching in from the lower right: sleeve, wrist, palm, curled fingers, one finger pressing
    {
      const target = BTN[opt.to];
      const ease = (u) => u * u * (3 - 2 * u);
      const rin = ease(seg(t, 0.9, 1.9)), rout = ease(seg(t, 2.6, 3.4));
      const reach = rin * (1 - rout);
      if (reach > 0.005) {
        const hov = t < 2.0 ? Math.sin(t * 9) * 2.5 * rin : 0; // slight tremor before the press
        const push = ease(seg(t, 1.95, 2.2)) * (1 - ease(seg(t, 2.3, 2.6))); // 0..1 finger press
        const bx = target[0], by = target[1];
        // fingertip: hovers off the button, then touches it
        const tipX = bx + 8 + (1 - push) * 20 + hov, tipY = by + 10 + (1 - push) * 16;
        const sx = 1330 + (tipX - 1330) * reach, sy = 880 + (tipY - 880) * reach;
        const ang = Math.atan2(sy - 880, sx - 1330); // direction of travel
        c.save();
        c.translate(sx, sy);
        c.rotate(ang + Math.PI);
        // now +x points back along the arm, tip at the origin, drawn pointing "left"
        c.lineCap = "round"; c.lineJoin = "round";
        // soft shadow on the panel
        c.fillStyle = "rgba(0,0,0,0.18)"; c.beginPath(); c.ellipse(40, 24, 110, 22, 0, 0, 7); c.fill();
        // sleeve and forearm
        const sl = c.createLinearGradient(0, -50, 0, 50); sl.addColorStop(0, "#3a3f45"); sl.addColorStop(1, "#23262a");
        c.fillStyle = sl; c.beginPath(); c.moveTo(250, -52); c.lineTo(520, -70); c.lineTo(520, 70); c.lineTo(250, 54); c.closePath(); c.fill();
        c.strokeStyle = "#181a1d"; c.lineWidth = 3; c.stroke();
        c.strokeStyle = "rgba(0,0,0,0.35)"; c.lineWidth = 3; [330, 400].forEach((x) => { c.beginPath(); c.moveTo(x, -58); c.quadraticCurveTo(x - 12, 0, x, 60); c.stroke(); });
        // cuff
        c.fillStyle = "#2c3036"; c.fillRect(236, -54, 22, 110);
        // wrist and palm
        const sk = c.createLinearGradient(0, -40, 0, 40); sk.addColorStop(0, "#d2b8a0"); sk.addColorStop(0.6, "#b99c84"); sk.addColorStop(1, "#8f7761");
        c.fillStyle = sk; c.beginPath();
        c.moveTo(246, -40); c.bezierCurveTo(200, -42, 160, -52, 112, -46);
        c.lineTo(92, -30); c.lineTo(92, 34); c.bezierCurveTo(140, 50, 200, 46, 246, 42); c.closePath(); c.fill();
        c.strokeStyle = "rgba(60,40,28,0.55)"; c.lineWidth = 2; c.stroke();
        // curled fingers (middle, ring, little) as knuckled bumps under the pointer
        [[-22, 30], [-4, 29], [14, 28]].forEach(([oy, w], i) => {
          c.fillStyle = i % 2 ? "#b3977f" : "#bfa38a";
          c.beginPath(); c.ellipse(86, 10 + oy + 14 * i * 0.2, 30, 11, 0, 0, 7); c.fill();
          c.strokeStyle = "rgba(60,40,28,0.5)"; c.lineWidth = 2; c.stroke();
        });
        // thumb folded along the side
        c.fillStyle = "#c2a68e"; c.beginPath(); c.ellipse(116, 38, 38, 13, -0.12, 0, 7); c.fill();
        c.strokeStyle = "rgba(60,40,28,0.5)"; c.stroke();
        // index finger: two segments, bends a little more on the press
        const bend = 0.12 + push * 0.12;
        const k1x = 70, k1y = -22; // knuckle
        const j2x = k1x - 62 * Math.cos(bend), j2y = k1y + 62 * Math.sin(bend) * -1 + 8;
        const tx2 = j2x - 52, ty2 = j2y + 6 + push * 3;
        c.strokeStyle = "#bda189"; c.lineWidth = 30; c.beginPath(); c.moveTo(k1x + 8, k1y); c.lineTo(j2x, j2y); c.stroke();
        c.strokeStyle = "#c8ad95"; c.lineWidth = 26; c.beginPath(); c.moveTo(j2x, j2y); c.lineTo(tx2, ty2); c.stroke();
        // nail and joint creases
        c.fillStyle = "#e0cbb8"; c.beginPath(); c.ellipse(tx2 + 6, ty2 - 6, 12, 7, 0.1, 0, 7); c.fill();
        c.strokeStyle = "rgba(60,40,28,0.45)"; c.lineWidth = 2;
        [j2x + 2, k1x - 14].forEach((x) => { c.beginPath(); c.moveTo(x, j2y - 11); c.lineTo(x, j2y + 13); c.stroke(); });
        c.restore();
        // press ring flashes on the button as it goes in
        if (push > 0.6) { c.strokeStyle = `rgba(255,200,110,${(push - 0.6) * 1.4})`; c.lineWidth = 4; c.beginPath(); c.arc(bx, by, 36 + (1 - push) * 40, 0, 7); c.stroke(); }
      }
    }
    // the light in the car, and the dark around it
    c.fillStyle = `rgba(0,0,0,${1 - light})`; c.fillRect(-20, -20, 1320, 760);
    const vg = c.createRadialGradient(640, 330, 140, 640, 360, 820);
    vg.addColorStop(0, "rgba(0,0,0,0)"); vg.addColorStop(1, "rgba(0,0,0,0.88)");
    c.fillStyle = vg; c.fillRect(-20, -20, 1320, 760);
    c.restore();
    // fade in at the start, out at the end
    const fade = t < 0.8 ? 1 - t / 0.8 : t > TOTAL - 0.7 ? (t - (TOTAL - 0.7)) / 0.7 : 0;
    wrap.style.background = "#000";
    cv.style.opacity = String(1 - Math.max(0, Math.min(1, fade)));
    if (t >= TOTAL) {
      if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
      state.phase = prevPhase === "elevride" ? "explore" : prevPhase;
      done();
      return;
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

let staffLevel = 1;
function updateStaffSign(dt) {
  if (!staffSignMat) return;
  staffSignTimer -= dt;
  if (staffSignTimer <= 0) {
    // mostly steady, with bursts of stutter and the odd full blackout
    const r = Math.random();
    staffLevel = r < 0.55 ? 1 : r < 0.8 ? 0.45 + Math.random() * 0.4 : r < 0.92 ? 0.12 : 0;
    staffSignTimer = staffLevel === 1 ? 0.15 + Math.random() * 0.9 : 0.04 + Math.random() * 0.1;
  }
  // walking up to the door: the sign, its halo and its light fade right down so nothing glares in your face
  const p = yawObject.position;
  const d = Math.hypot(p.x - 3.5, p.z - 8.0);
  const prox = Math.max(0.06, Math.min(1, (d - 0.6) / 3.2));
  const level = staffLevel;
  const c = level * (0.25 + 0.75 * prox);
  staffSignMat.color.setRGB(c, c, c);
  if (staffHaloMat) staffHaloMat.opacity = level * prox * prox;
  if (staffSignLight) staffSignLight.intensity = STAFF_SIGN_LEVEL * 1.1 * level * prox * prox;
}

// The first time you step through the front door your view drifts left, toward the flickering STAFF sign.
let entryLookLeft = 0;
function updateEntryLook(dt) {
  const p = yawObject.position;
  if (state.phase === "explore" && !state.flags.entryLook && p.z < 13.3 && p.z > 11 && p.x > 6 && p.x < 11) {
    state.flags.entryLook = true;
    entryLookLeft = 0; // no forced camera turn on entry
  }
  if (entryLookLeft > 0 && state.phase === "explore") {
    const step = Math.min(entryLookLeft, dt * 0.4);
    yawObject.rotation.y += step;
    entryLookLeft -= step;
  }
}

function updateDeskLampFlicker(dt) {
  if (!deskLamp) return;
  deskLampNextFlicker -= dt;
  if (deskLampNextFlicker <= 0 && deskLampFlickerLeft <= 0) {
    deskLampFlickerLeft = 0.3 + Math.random() * 0.5; // a short stutter every so often
    deskLampNextFlicker = 6 + Math.random() * 10;
  }
  let level = 1;
  if (deskLampFlickerLeft > 0) {
    deskLampFlickerLeft -= dt;
    level = Math.random() < 0.55 ? 0.08 + Math.random() * 0.4 : 1;
  }
  deskLamp.intensity = DESK_LAMP_LEVEL * 1.1 * (0.85 + 0.15 * level); // the room barely changes; the bulb itself does the flashing
  if (deskBulbMat) deskBulbMat.color.setRGB(1 * (0.3 + 0.7 * level), 0.82 * (0.3 + 0.7 * level), 0.48 * (0.3 + 0.7 * level));
}

// Drains the battery while genuinely on, smoothly ramps the light's actual
// intensity toward its target instead of snapping instantly (a real
// flashlight has a beat of inertia switching on/off), and adds an erratic
// flicker once the charge is nearly gone — the visual cue that it's about
// to die, before it actually does.
// How close is the thing the beam is hitting? Light is inverse-square, so a door
// half a metre away would blaze and bounce glare back; dim the beam as you get close.
let beamClose = 0, beamScale = 1, beamDist = 15, beamTick = 0, beamRay = null;
function measureBeam(dt) {
  beamTick -= dt;
  if (beamTick <= 0) {
    beamTick = 0.06;
    try {
      if (!beamRay) beamRay = new THREE.Raycaster();

camera.getWorldPosition(_bmO || (_bmO = new THREE.Vector3()));
camera.getWorldDirection(_bmD || (_bmD = new THREE.Vector3()));

beamRay.set(_bmO, _bmD);
beamRay.camera = camera;
beamRay.far = 6;

const hit = beamRay
  .intersectObject(worldGroup, true)
  .find((h) => h.object && h.object.isMesh === true);
      beamDist = hit && hit.distance != null ? hit.distance : 15;
    } catch (e) { beamDist = 15; }
    // backup: march the view ray through the map, so walls and floors count even if the mesh test misses
    try {
      for (let t = 0.1; t < Math.min(beamDist, 6); t += 0.1) {
        const x = _bmO.x + _bmD.x * t, y = _bmO.y + _bmD.y * t, z = _bmO.z + _bmD.z * t;
        if (y < 0 || y > WALL_HEIGHT || isWall(x, z)) { beamDist = t; break; }
      }
    } catch (e) {}
  }
  // brightness on a surface falls with distance squared, so scale the beam with distance squared:
  // anything within ~3.5 m is lit about as brightly as something 4 m away, never a blown-out disc
  const want = beamDist >= 4.5 ? 1 : Math.max(0.02, Math.min(1, Math.pow(beamDist / 4, 2) * 0.8));
  beamScale += (want - beamScale) * Math.min(1, dt * 12);
  beamClose = 1 - beamScale;
}
let _bmO = null, _bmD = null;
let lowBattTimer = 1, lowBattBlink = 0;
function updateFlashlight(dt) {
  const wantsOn = hasFlashlightOn();
  measureBeam(dt);

  if (wantsOn) {
    state.batteryLevel = Math.max(0, state.batteryLevel - BATTERY_DRAIN_RATE * dt);
    if (state.batteryLevel <= 0) {
      state.batteryLevel = 0;
      state.flashlightOn = false;
    }
  }

  let targetIntensity = hasFlashlightOn() && scareBlackout <= 0 ? FLASHLIGHT_MAX_INTENSITY * beamScale : 0;

  // a healthy battery never flickers. Below 40% it starts to misbehave, and the lower it gets the more often and the harder:
  // a single shallow dip now and then, then proper blinks, then constant stutter and near-blackouts at the end.
  const low = hasFlashlightOn() ? Math.max(0, Math.min(1, (40 - state.batteryLevel) / 40)) : 0; // 0 at 40% or more, 1 when empty
  if (low > 0) {
    lowBattTimer -= dt;
    if (lowBattTimer <= 0) {
      lowBattTimer = (16 - 14 * low) * (0.6 + Math.random() * 0.8); // about 16 s apart at 40%, about 2 s apart at the end
      lowBattBlink = 0.32;
    }
    if (lowBattBlink > 0) {
      lowBattBlink -= dt;
      const ph = 0.32 - lowBattBlink;
      if (low < 0.3) { if (ph < 0.08) targetIntensity *= 0.35; } // one soft dip
      else if (ph < 0.08 || (ph > 0.15 && ph < 0.23)) targetIntensity *= 0.04; // two quick drops of the beam
    }
    flashlightFlickerTimer += dt;
    if (flashlightFlickerTimer > 0.07) {
      flashlightFlickerTimer = 0;
      if (low > 0.35 && Math.random() < ((low - 0.35) / 0.65) * 0.65) targetIntensity *= 0.1 + Math.random() * 0.3; // stutter, constant near the end
    }
  } else lowBattBlink = 0;

  const diff = targetIntensity - flashlightCurrentIntensity;
  const step = FLASHLIGHT_RAMP_SPEED * dt;
  flashlightCurrentIntensity =
    Math.abs(diff) <= step ? targetIntensity : flashlightCurrentIntensity + Math.sign(diff) * step;
  // down in the basement the beam throws further and brighter so you can actually see the rooms
  const inCellar = levelOf(yawObject.position.x) === 2;
  flashlightLight.distance = inCellar ? 26 : 18;
  flashlightLight.intensity = flashlightCurrentIntensity * (inCellar ? 1.3 : 1);

  // spill + bounce follow the beam's real output (so flicker and low battery affect them too)
  const outK = flashlightCurrentIntensity / FLASHLIGHT_MAX_INTENSITY; // 0..~1 (beamScale included)
  flashSpill.intensity = outK * (inCellar ? 2.2 : 1.6) * (0.5 + 0.5 * beamScale);
  flashSpill.distance = inCellar ? 14 : 10;
  bounceTick -= dt;
  if (bounceTick <= 0) {
    bounceTick = 0.07;
    try {
      camera.getWorldPosition(_bmO); camera.getWorldDirection(_bmD);
      let hd = 22;
      for (let t = 0.3; t < 22; t += 0.25) {
        const x = _bmO.x + _bmD.x * t, y = _bmO.y + _bmD.y * t, z = _bmO.z + _bmD.z * t;
        if (y < 0.05 || y > WALL_HEIGHT || isWall(x, z)) { hd = t; break; }
      }
      bounceDist = hd;
    } catch (e) { bounceDist = 8; }
  }
  if (!_bmO || !_bmD) return updateBatteryHud();
  const bd = Math.max(0.6, bounceDist - 0.7); // sit just off the surface, toward you
  flashBounce.position.set(_bmO.x + _bmD.x * bd, Math.max(0.4, Math.min(WALL_HEIGHT - 0.3, _bmO.y + _bmD.y * bd)), _bmO.z + _bmD.z * bd);
  // longer throws (a hallway) bounce more; a wall right in your face bounces little so it never blooms
  const throwK = Math.min(1, bounceDist / 9) * 0.8 + 0.2;
  flashBounce.intensity += (outK * 2.6 * throwK * (inCellar ? 1.3 : 1) - flashBounce.intensity) * Math.min(1, dt * 10);
  flashBounce.distance = Math.min(12, 5 + bounceDist * 0.35);

  updateBatteryHud();
}
let bounceTick = 0, bounceDist = 8;

// change batteries: the quick key (R) or Use in the inventory
function useBatteries() {
  if (state.hiding || state.flags.capturePhase === "bound") return false;
  if (state.batteries <= 0 || state.batteryLevel >= 100) return false;
  state.batteries -= 1;
  state.batteryLevel = 100;
  playClick();
  return true;
}

function updateBatteryHud() {
  const hud = document.getElementById("battery-hud");
  if (!state.inventory.flashlight) {
    hud.classList.add("hidden");
    return;
  }
  hud.classList.remove("hidden");
  const pct = Math.round(state.batteryLevel);
  const fill = document.getElementById("battery-fill");
  fill.style.width = pct + "%";
  fill.style.background = pct < 20 ? "#8a1f1f" : pct < 50 ? "#c9a15c" : "#5c8a52";
  // spare batteries are shown right next to the charge, so it is always clear how many you carry
  document.getElementById("battery-pct").textContent = pct + "%" + (state.batteries > 0 ? "  +" + state.batteries + " spare" : "");
  if (state.batteries > 0 && pct < 40) hintOnce("battLow", "Flashlight low: press " + kn("battery") + " to change batteries");
}

// ---- mouse look (pointer lock) -------------------------------------------------

function onPointerLockChange() {
  const hint = document.getElementById("pointer-lock-hint");
  const locked = document.pointerLockElement === renderer.domElement;
  const shouldShowHint = state.phase === "explore" && !state.activeNpc && !locked;
  hint.classList.toggle("hidden", !shouldShowHint);
}

function onMouseMove(e) {
  if (state.phase !== "explore" || document.pointerLockElement !== renderer.domElement || state.activeNpc || state.hiding) return;
  yawObject.rotation.y -= e.movementX * MOUSE_SENSITIVITY * state.settings.sens;
  camera.rotation.x -= e.movementY * MOUSE_SENSITIVITY * state.settings.sens;
  camera.rotation.x = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, camera.rotation.x));
}

document.addEventListener("pointerlockchange", onPointerLockChange);
document.addEventListener("mousemove", onMouseMove);
document.addEventListener("mousedown", (e) => {
  if (state.phase !== "explore" || e.button !== 0 || document.pointerLockElement !== renderer.domElement) return;
  if (johnFightActive() && state.held === "axe") { swingAxe(); return; }
  const t = state.phase === "explore" && !state.activeNpc && !state.transition ? nearestInteractable() : null;
  if (t && t.label) beginDoorPress("mouse");
  else swingAxe();
});
document.addEventListener("mouseup", e => { if (e.button === 0) endDoorPress("mouse"); });
document.addEventListener("pointerlockchange", () => { if (!document.pointerLockElement) doorPress = null; });
canvas.addEventListener("click", () => {
  if (state.phase === "explore" && !state.activeNpc && document.pointerLockElement !== renderer.domElement) {
    renderer.domElement.requestPointerLock();
  }
});

// ---- interaction (proximity + "E") -------------------------------------------

// Door focus is shared by every hinged door, on both faces and throughout its swing.
function playerBlocksDoor(door) {
  const p = yawObject.position, r = PLAYER_RADIUS + 0.02;
  const x = Math.floor(door.x), z = Math.floor(door.y);
  return p.x + r > x && p.x - r < x + 1 && p.z + r > z && p.z - r < z + 1;
}
function doorCloseBlockReason(door) {
  if (playerBlocksDoor(door)) return "Step clear of the doorway to close it";
  if (door.id === "f2s4" && state.flags.tenantRun && Math.abs(state.flags.tenantRun.z - door.y) < 1.25)
    return "Let the tenant through";
  const e = state.entity;
  if ((e.mode === "active" && Math.hypot(e.x - door.x, e.z - door.y) < 1.1)
    || husks.some(h => h.mode !== "dead" && h.mode !== "gone" && Math.hypot(h.x - door.x, h.z - door.y) < 1.0)) return "Something is blocking the doorway";
  return "";
}
function doorApproachVisible(door, x, z) {
  const p = yawObject.position, steps = Math.max(1, Math.ceil(Math.hypot(x - p.x, z - p.z) / 0.08));
  const dc = Math.floor(door.x), dr = Math.floor(door.y);
  for (let i = 1; i < steps; i++) {
    const sx = p.x + (x - p.x) * i / steps, sz = p.z + (z - p.z) * i / steps;
    // A closed door fills its own collision cell; it must not hide its own handle.
    if (Math.floor(sx) === dc && Math.floor(sz) === dr) {
      if (solids.some(s => sx > s.minX && sx < s.maxX && sz > s.minZ && sz < s.maxZ)) return false;
      continue;
    }
    if (isWall(sx, sz)) return false;
  }
  return true;
}
function focusedDoorTarget() {
  if (state.hiding) return null;
  const p = yawObject.position, fx = -Math.sin(yawObject.rotation.y), fz = -Math.cos(yawObject.rotation.y);
  const eyeY = p.y + camera.position.y, pitch = Math.tan(camera.rotation.x);
  let best = null, bestScore = -Infinity;
  for (const door of doorList()) {
    if (levelOf(door.x) !== levelOf(p.x)) continue;
    const open = isDoorOpen(door);
    if (open && door.noClose) continue;
    const reach = open ? 3 : Math.max(1.8, door.interactionDistance || 1.4);
    if (Math.hypot(door.x - p.x, door.y - p.z) > reach + DOOR_W) continue;
    const pivot = doorPivots[door.id];
    const frameYaw = door.frameYaw || 0;
    const angle = pivot ? pivot.rotation.y : frameYaw + (open ? (door.openAngle ?? DOOR_OPEN_ANGLE) : 0);
    const frameX = Math.cos(frameYaw), frameZ = -Math.sin(frameYaw);
    const points = [-0.3, 0, 0.3].map(offset => ({ x: door.x + frameX * offset, z: door.y + frameZ * offset }));
    const hingeX = door.x - frameX * DOOR_W / 2, hingeZ = door.y - frameZ * DOOR_W / 2;
    for (const t of [0.2, 0.5, 0.85]) points.push({ x: hingeX + Math.cos(angle) * DOOR_W * t, z: hingeZ - Math.sin(angle) * DOOR_W * t });
    for (const point of points) {
      const dx = point.x - p.x, dz = point.z - p.z, distance = Math.hypot(dx, dz);
      if (distance < 0.08 || distance > reach) continue;
      const aim = (dx * fx + dz * fz) / distance, height = eyeY + pitch * distance;
      if (aim < 0.75 || height < 0.4 || height > DOOR_H + 0.15 || !doorApproachVisible(door, point.x, point.z)) continue;
      const score = aim - distance * 0.04;
      if (score <= bestScore) continue;
      bestScore = score;
      const insideApt2 = door.id === "apt2" && inApt2(p.x, p.z);
      const locked = door.locked && !(door.keyId && state.inventory[door.keyId]) && !insideApt2;
      const blocked = open ? doorCloseBlockReason(door) : "";
      const latched = !open && isServiceDoorLatched(door);
      let label = open ? "Close Door" : locked ? "Try Locked Door" : "Open Door";
      if (latched) label = p.x > door.x ? "Unlatch Service Door" : "Latched from the apartment side";
      best = { type: "door", id: door.id, label: blocked || label, status: !!blocked || (latched && p.x <= door.x) };
    }
  }
  return best;
}

function canPeekAt(target) {
  return target?.type === "door" && target.label === "Open Door" && !target.status;
}
function beginDoorPress(input) {
  if (state.activeNpc || state.transition || state.phase !== "explore") return;
  if (doorPress) return;
  const target = nearestInteractable();
  if (!state.hiding && !state.reach && canPeekAt(target)) {
    doorPress = { input, target, time: 0, forward: keys.has("w") || keys.has("arrowup") || padMoveY > 0.55 };
  } else handleInteract();
}
function validDoorPress() {
  if (state.phase !== "explore" || state.activeNpc || state.transition || state.hiding) return false;
  const door = doorList().find(d => d.id === doorPress.target.id);
  return door && !isDoorOpen(door) && Math.hypot(yawObject.position.x-door.x,yawObject.position.z-door.y)<2.2;
}
function endDoorPress(input) {
  if (doorPress?.input !== input) return;
  const tap = doorPress.time < 0.25 && validDoorPress();
  const target = doorPress.target;
  doorPress = null;
  if (tap) handleInteract(target);
}
function nearestInteractable() {
  if (state.transition) return null;
  if (state.flags.capturePhase === "bound") {
    return { type: "restraint", label: "Rock the chair (" + (state.flags.chairMoves || 0) + "/3)" };
  }
  const focusedDoor = focusedDoorTarget();
  if (focusedDoor) return focusedDoor;
  const px = yawObject.position.x;
  const py = yawObject.position.z; // grid "y" is world Z
  if (px >= 38 && px <= 42 && py >= 9 && !state.flags.tenantRun && !state.flags.tenantSafe) {
    const [x,z] = TENANT_ROUTE[0], dx = x-px, dz = z-py, d = Math.hypot(dx,dz);
    const yaw = yawObject.rotation.y;
    if (d < 1.35 && -dx*Math.sin(yaw)-dz*Math.cos(yaw) > d*0.8 && hasLineOfSight(px,py,x,z))
      return { type: "hotspot", id: "tenant17", label: state.flags.tenantWaiting ? "Signal the tenant" : "Speak to the tenant" };
  }
  const inStorage = inStorageRoom(px, py);
  if (finale?.mode === "downed") {
    const phone = HOTSPOTS.find((h) => h.finalePhone);
    if (Math.hypot(px - phone.x, py - phone.y) < 1.25 && camera.rotation.x > -0.26) {
      return { type: "hotspot", id: phone.id, label: "Call the Police" };
    }
    if (facesJohn(1.65)) return { type: "finaleJohn", label: "Confront John" };
  }
  let closest = null;
  let closestDist = INTERACT_DIST;
  let searchedTarget = null, searchedDist = 1.4;

  NPCS.forEach((npc) => {
    const d = Math.hypot(npc.x - px, npc.y - py);
    if (d < closestDist) {
      closestDist = d;
      closest = { type: "npc", id: npc.id, label: `Talk to the ${capitalize(npc.id)}` };
    }
  });

  ITEMS.forEach((item) => {
    if (state.inventory[item.id] || item.hidden) return;
    const d = Math.hypot(item.x - px, item.y - py);
    if (item.id === "axe" && d < closestDist) {
      if (camera.rotation.x > -0.3) { hintOnce("lookdown", "Look closer."); return; }
    }
    if (d < closestDist) {
      closestDist = d;
      closest = { type: "item", id: item.id, label: `Pick up ${item.name}` };
    }
  });

  if (closest) return closest;

  // Looking away from a door leaves nearby furniture, fixtures and pickups available.
  let doorTarget = null;
  let doorDist = Infinity;
  FIXTURES.forEach((f) => {
    const d = Math.hypot(f.x - px, f.y + 0.5 - py);
    if (d < 1.4 && d < doorDist) {
      const label = f.id === "elevator" && state.flags.elevatorStuck ? "" : f.label;
      if (label === "" && doorTarget) return; // a dead fixture never takes the prompt from a door
      doorDist = d;
      doorTarget = { type: "fixture", id: f.id, label };
    }
  });
  HOTSPOTS.forEach((h) => {
    if (h.hide && h.disabled) return;
    if ((h.storageCover || h.storageAlarm || h.storageExit) && !inStorage) return;
    if (h.optionalSupply && (!insideOptionalSupplyRoom(px, py) || !hasLineOfSight(px, py, h.x, h.y))) return;
    if (h.serviceBell && !hasLineOfSight(px, py, h.x, h.y)) return;
    if (h.intercom && (!atIntercom(h) || state.flags.finale)) return;
    if (h.tenant && (state.flags.tenantRun || state.flags.tenantSafe || py < 9 || !hasLineOfSight(px, py, h.x, h.y))) return;
    if (h.upstairsTv && (!inUpstairsTvRoom(px, py) || !hasLineOfSight(px, py, h.x, h.y))) return;
    if (h.victim && !hasLineOfSight(px, py, h.x, h.y)) return;
    if (h.id === "boards" && state.flags.boardsChopped) return;
    const d = Math.hypot(h.x - px, h.y - py);
    if (d < 1.4 && d < doorDist) {
      let label = h.label;
      if (h.intercom && state.flags.lineCall) label = "Intercom line busy";
      if (h.tenant && state.flags.tenantWaiting) label = "Signal the tenant";
      if (h.id === "line17" && state.flags.tenantWaiting && state.flags.lineCall && !state.flags.tenantRun && !state.flags.tenantSafe) label = "Signal the tenant";
      if (h.rescueStair && state.flags.tenantSafe) label = "Take service stairs";
      let lootKey;
      if (h.id === "drawers") label = (state.flags.drawers || 0) >= 3 ? (state.inventory.staffKey ? "Empty: reception drawers" : "Take Staff Key") : "Open drawer " + ((state.flags.drawers || 0) + 1) + ((state.flags.drawers || 0) ? " (previous drawer empty)" : "");
      if (h.id === "breaker") label = state.flags.powerOn ? "Breaker Panel" : "Power On";
      if (h.id === "boards") label = ""; // no prompt: you have to try things
      if (h.loot) {
        const action = furnitureAction(h); label = action.label; lootKey = action.lootKey;
      }
      // A completed search is a status marker; actionable doors/lockers still take priority.
      if (label.startsWith("Searched:") || label.startsWith("Empty:")) {
        if (d < searchedDist) { searchedDist = d; searchedTarget = { type: "hotspot", id: h.id, label, searched: true }; }
        return;
      }
      if (h.lever !== undefined) label = (state.flags.leverSeq || []).includes(h.lever) ? "" : (state.flags.leverFit || []).includes(h.lever) ? h.label : (spareHandles() > 0 ? "Fit Handle" : "Bare Lever");
      if (h.hide) label = h.label || "Hide";
      if (h.serviceBell || h.upstairsTv) {
        const status = h.serviceBell ? serviceBellStatus() : upstairsTvStatus();
        if (status) {
          if (d < searchedDist) { searchedDist = d; searchedTarget = { type: "hotspot", id: h.id, label: status, status: true }; }
          return;
        }
      }
      if (h.lightSwitch) label = state.flags.apt2Light ? "" : "Flip Light Switch";
      if (h.elevatorDown && state.inventory.elevKey) label = "Use Elevator Key";
      if (h.storageExit && state.inventory.storageKey) {
        label = storageExitIsClear() ? "Unlock Door and Escape" : "Listen at the Door";
      }
      if (h.storageAlarm && state.flags.storagePatrol?.ringIn > 0) label = "Alarm Is Winding Down";
      if (h.finalGateLever && ["downed", "dead"].includes(finale?.mode)) label = "";
      if (h.finaleExit) label = state.flags.finaleOutcome === "kill" ? h.label : "";
      if (h.finaleAxe && state.inventory.axe) label = "";
      if (h.finalePhone && finale?.mode === "downed") label = "Call the Police";
      if (h.id === "finaleNote" && johnFightActive()) label = "";
      // A hotspot with no prompt (already searched, used, pulled, or not ready) must not hide a door or a locker
      // that is nearby. The boards are the one silent hotspot that still has to work, and only when no door is in reach.
      if (label === "" && !(h.id === "boards" && !doorTarget)) return;
      doorDist = d;
      doorTarget = { type: "hotspot", id: h.id, label, lootKey };
    }
  });
  if (doorTarget && searchedTarget) doorTarget.searchedNearby = searchedTarget.label;
  return doorTarget || searchedTarget;
}

// Walking on stairs: the camera follows the steps; reaching the far end fades out and moves you to the next level.
function updatePlayerHeight(dt) {
  const p = yawObject.position;
  if (state.hiding) { p.y = EYE_HEIGHT + floorHeight(state.hiding.fx, state.hiding.fz); camera.position.y = -0.1; yawObject.rotation.y = state.hiding.yaw; camera.rotation.set(0, 0, 0); return; }
  if (state.transition) {
    state.transition.t += dt;
    const tr = state.transition;
    if (!tr.done && tr.t >= 0.3) {
      tr.done = true;
      travel(tr.to);
      p.y = state.flags.capturePhase === "bound" ? 1.06 : EYE_HEIGHT + floorHeight(p.x, p.z);
    }
    if (tr.t >= 0.65) {
      state.transition = null;
      document.getElementById("transition-fade").classList.remove("active");
      if (state.flags.capturePhase === "bound") say("My wrists are tied. I can rock the chair.", 3200);
    }
    return;
  }
  crouchK += ((state.phase === "explore" && state.crouch ? 1 : 0) - crouchK) * Math.min(1, dt * 9);
  const target = state.flags.capturePhase === "bound" ? 1.06 : EYE_HEIGHT - CROUCH_DROP * crouchK - reachDrop + floorHeight(p.x, p.z);
  p.y += (target - p.y) * Math.min(1, dt * 10);
  const s = stairAt(p.x, p.z);
  if (s && s.to && state.phase === "explore") {
    const t = (s.z0 - p.z) / (s.z0 - s.z1);
    if (t >= 0.94) startTransition(s.to);
  }
  // step through an open apartment door and you are inside the flat
  if (state.phase === "explore" && !state.transition) {
    const pt = PORTALS.find((q) => state.doorsOpen[q.door] && p.x >= q.x0 && p.x < q.x1 && p.z > 3.5 && p.z < q.z);
    if (pt) startTransition(pt.to);
  }
}
function startTransition(to) {
  state.transition = { t: 0, to, done: false };
  keys.clear();
  const f = document.getElementById("transition-fade");
  f.classList.remove("hidden");
  f.classList.add("active");
}

function travel(to) {
  playClick();
  yawObject.position.x = to.x;
  yawObject.position.z = to.y;
  yawObject.rotation.y = to.yaw;
  yawObject.position.y = EYE_HEIGHT;
  keys.clear();
  buildWorld(); // lights are built per level
}

function capitalize(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function updateTutorialBanner() {
  const b = document.getElementById("tutorial-banner");
  if (!b) return;
  b.classList.toggle("hidden", !(state.flags.tut === "open" && state.phase === "explore"));
}

// First-time control hints: each control is explained once, at the bottom of the screen, the first time it matters.
let hintEl = null;
let hintUntil = 0;
function hintBusy() {
  return performance.now() < hintUntil;
}
function hideHint() {
  hintUntil = 0;
  if (hintEl) hintEl.style.opacity = "0";
}
function showMessage(text) {
  try {
    if (!hintEl) {
      hintEl = document.createElement("div");
      hintEl.className = "interact-prompt";
      hintEl.style.cssText = "position:fixed;z-index:60;opacity:0;transition:opacity 0.5s";
      document.body.appendChild(hintEl);
    }
    hintEl.textContent = text;
    hintEl.style.opacity = "1";
    hintUntil = performance.now() + 1800;
    setTimeout(() => { if (performance.now() >= hintUntil - 50 && hintEl) hintEl.style.opacity = "0"; }, 1800);
  } catch (e) {}
}
function hintOnce(key, text) {
  if (state.hiding) return false;
  if (!state.flags.hints) state.flags.hints = {};
  if (state.flags.hints[key] || hintBusy() || state.phase !== "explore") return false;
  state.flags.hints[key] = true;
  try {
    if (!hintEl) {
      hintEl = document.createElement("div");
      hintEl.className = "interact-prompt"; // the same box as every other instruction
      hintEl.style.cssText = "position:fixed;z-index:60;opacity:0;transition:opacity 0.5s";
      document.body.appendChild(hintEl);
    }
    hintEl.textContent = text;
    hintEl.style.opacity = "1";
    hintUntil = performance.now() + 4500;
    setTimeout(() => { if (performance.now() >= hintUntil - 50 && hintEl) hintEl.style.opacity = "0"; }, 4500);
  } catch (e) {}
  return true;
}
function updateControlHints() {
  if (!state.settings.showPrompts || state.activeNpc || state.transition || state.phase !== "explore") return;
  const p = yawObject.position;
  if (!state.inventory.flashlight || state.flags.tut) { /* movement basics only before the light is found */ }
  if (walkedDist < 1.5) hintOnce("move", "Move with " + [kn("forward"), kn("left"), kn("back"), kn("right")].join(" ") + ", look with the mouse");
  else if (walkedDist > 5) hintOnce("run", "Hold " + kn("sprint") + " to run");
  if (state.inventory.flashlight && !state.flags.tut && !state.flashlightOn && state.batteryLevel > 0) hintOnce("f", "Press " + kn("flash") + " to turn on flashlight");
  if (state.batteries > 0) hintOnce("battUse", "Spare batteries: press " + kn("battery") + " to change them when the flashlight runs low");
}

function updateInteractPrompt() {
  updateTutorialBanner();
  updateControlHints();
  const prompt = document.getElementById("interact-prompt");
  if (state.activeNpc || state.hiding || state.phase === "breaker" || (!state.settings.showPrompts && state.flags.capturePhase !== "bound")) {
    prompt.classList.add("hidden");
    return;
  }
  const target = nearestInteractable();
  if (state.held === "axe" && state.inventory.axe && !state.flags.axeSwung && state.phase === "explore" && (!target || !target.label)) {
    prompt.textContent = "[Click] Swing Axe";
    prompt.classList.remove("hidden");
    return;
  }
  if (!target) {
    prompt.classList.add("hidden");
    return;
  }
  if (!target.label) {
    prompt.classList.add("hidden");
    return;
  }
  if (hintBusy() && target.type === "door") hideHint();
  if (hintBusy()) { prompt.classList.add("hidden"); return; }
  prompt.textContent = (target.searchedNearby ? target.searchedNearby + " \u00B7 " : "") + (target.searched || target.status ? target.label : "Press " + kn("interact") + " to " + target.label.toLowerCase());
  if (canPeekAt(target)) prompt.textContent = doorPress?.time >= 0.25
    ? "Release to close / move forward to open" : "Tap " + kn("interact") + " to open / hold to peek";
  prompt.classList.remove("hidden");
}

// Containers open immediately. Their visible contents stay put until the player takes them.
const FURNITURE_OPEN_NOISE_RANGE = 6;
function optionalSupplyMask() {
  if ((state.flags.looted || {})[OPTIONAL_SUPPLIES.id]) return 0;
  const taken = state.flags.supplyTaken || {};
  return (taken.battery ? 0 : 1) | (taken.can0 ? 0 : 2) | (taken.can1 ? 0 : 4);
}
function furnitureContents(h) {
  if (h.optionalSupply) {
    const mask = optionalSupplyMask();
    return [{ key: "battery", name: "Spare Battery", bit: 1 }, { key: "can0", name: "Tin Can", bit: 2 }, { key: "can1", name: "Tin Can", bit: 4 }].filter(it => mask & it.bit);
  }
  return lootList(h).filter(id => ITEMS.some(it => it.id === id) && !state.inventory[id]).map(id => ({ id, key: id, name: ITEMS.find(it => it.id === id).name }));
}
function furnitureIsOpen(h) {
  return !!(isDoorSpot(spotOf(h)) ? (state.flags.doorsOpenA || {})[h.id] : (state.flags.furnitureOpen || {})[h.id]);
}
function furnitureAction(h) {
  const name = h.optionalSupply ? "supply case" : h.label.replace(/^(Search|Check|Open)\s+/i, "");
  const pillow = spotOf(h)?.sp.anim === "pillow";
  const items = furnitureContents(h), inspected = !!(state.flags.inspected || {})[h.id];
  if (h.victim && inspected && !items.length) return { label: "Searched: body" };
  if (h.victim && !furnitureIsOpen(h)) return { label: "Search body" };
  if (!furnitureIsOpen(h)) return { label: (pillow ? "Lift " : "Open ") + name + (inspected ? items.length ? " (items inside)" : " (empty)" : "") };
  if (!items.length) return { label: (pillow ? "Lower " : "Close ") + name + " (empty)" };
  let selected = items[0], best = -Infinity;
  const direction = new THREE.Vector3(), origin = new THREE.Vector3(); camera.getWorldDirection(direction); camera.getWorldPosition(origin);
  for (const item of items) {
    const view = openAnims.find(a => a.h.id === h.id);
    const object = h.optionalSupply ? optionalSupplyVisual?.slots[item.key] : view?.taken.children.find(o => o.userData.lootId === item.key);
    if (!object) continue;
    const delta = object.getWorldPosition(new THREE.Vector3()).sub(origin).normalize(), alignment = direction.dot(delta);
    if (alignment > best) { best = alignment; selected = item; }
  }
  return { label: "Take " + selected.name, lootKey: selected.key };
}
function removeFurnitureView(index) {
  const a = openAnims[index];
  if (a.pillow) {
    const p = a.pillow; p.m.position.set(p.bx, p.by, p.bz); p.m.rotation.x = 0;
  }
  worldGroup.remove(a.G);
  const disposed = new Set();
  a.G.traverse(o => {
    for (const resource of [o.geometry, ...(Array.isArray(o.material) ? o.material : [o.material])]) if (resource && !disposed.has(resource)) { disposed.add(resource); resource.dispose(); }
    if (o.isLight) o.dispose();
  });
  openAnims.splice(index, 1);
}
function clearFurnitureViews() {
  for (let i = openAnims.length - 1; i >= 0; i--) removeFurnitureView(i);
}
function restoreFurnitureContents() {
  for (const h of HOTSPOTS) if (h.loot && !h.optionalSupply && levelOf(h.x) === levelOf(yawObject.position.x) && furnitureIsOpen(h)) startOpenAnim(h);
  updateOpenAnims();
}
function interactFurniture(h, requestedKey) {
  if (state.phase !== "explore" || state.reach || state.swing || state.transition || state.hiding || state.activeNpc) return;
  const p = yawObject.position;
  if (levelOf(p.x) !== levelOf(h.x) || Math.hypot(p.x - h.x, p.z - h.y) >= 1.4) return;
  if (h.optionalSupply && (!insideOptionalSupplyRoom(p.x, p.z) || !hasLineOfSight(p.x, p.z, h.x, h.y))) return;
  const items = furnitureContents(h);
  if (!furnitureIsOpen(h)) {
    state.flags.inspected = state.flags.inspected || {}; state.flags.inspected[h.id] = true;
    state.flags.furnitureOpen = state.flags.furnitureOpen || {}; state.flags.furnitureOpen[h.id] = true;
    if (!items.length) { state.flags.looted = state.flags.looted || {}; state.flags.looted[h.id] = true; }
    if (isDoorSpot(spotOf(h))) { toggleDoor(h); startOpenAnim(h); }
    else {
      if (!h.victim) playDrawerSound(!!h.optionalSupply);
      else playClick();
      if (!h.optionalSupply) startOpenAnim(h);
    }
    if (h.optionalSupply && optionalSupplyVisual) optionalSupplyVisual.lid.rotation.x = -2.2;
    emitHunterNoise(h.x, h.y, h.optionalSupply ? OPTIONAL_SUPPLIES.noiseRange : FURNITURE_OPEN_NOISE_RANGE, "container");
    return;
  }
  if (items.length) {
    const item = requestedKey ? items.find(it => it.key === requestedKey) : items[0];
    if (!item) return;
    state.flags.looted = state.flags.looted || {};
    if (h.optionalSupply) {
      state.flags.supplyTaken = state.flags.supplyTaken || {}; state.flags.supplyTaken[item.key] = true;
      if (item.key === "battery") state.batteries = (state.batteries || 0) + 1;
      else state.cans = (state.cans || 0) + 1;
      if (items.length === 1) state.flags.looted[h.id] = true;
      showPickup(item.name); playClick(); buildWorld();
    } else {
      if (items.length === 1) state.flags.looted[h.id] = true;
      collectItem(item.id); updateOpenAnims();
    }
    return;
  }
  if (h.victim) return;
  state.flags.furnitureOpen = state.flags.furnitureOpen || {}; state.flags.furnitureOpen[h.id] = false;
  if (isDoorSpot(spotOf(h))) toggleDoor(h);
  else {
    const index = openAnims.findIndex(a => a.h.id === h.id); if (index >= 0) removeFurnitureView(index);
    playDrawerSound(!!h.optionalSupply);
  }
  if (h.optionalSupply && optionalSupplyVisual) optionalSupplyVisual.lid.rotation.x = 0;
  emitHunterNoise(h.x, h.y, h.optionalSupply ? OPTIONAL_SUPPLIES.noiseRange : FURNITURE_OPEN_NOISE_RANGE, "container");
}

function handleInteract(pre) {
  if (state.phase !== "explore" || state.transition) return;
  if (state.activeNpc || state.flags.tut === "open" || (state.reach && !pre)) return;
  if (state.flags.capturePhase === "bound") {
    rockCaptivityChair();
    return;
  }
  if (state.hiding) { exitHide(false); return; }
  const target = pre || nearestInteractable();
  if (!target) return;
  if (target.type === "finaleJohn") {
    if (finale?.mode === "downed" && facesJohn(1.65)) openDialogue("johnEnding");
    return;
  }
  if (!pre && !(target.type === "fixture" && target.id === "elevator")) {
    const rf = reachFor(target);
    if (rf && rf.low) { startReach({ ...rf, cb: () => handleInteract(target) }); return; }
    if (rf && rf.line) afterGameplay(() => maria(rf.key, rf.line), 400);
  }

  if (target.type === "fixture") {
    const f = FIXTURES.find((x) => x.id === target.id);
    if (f.id === "elevator") {
      if (elevAnim !== null) return;
      if (!state.flags.powerOn) {
        playClick();
        showMessage("No power");
      } else {
        playDing();
        elevAnim = 0;
      }
      return;
    }
    if (f.sound === "click") playClick();
    else playKnock();
    addLog(f.text);
  } else if (target.type === "door") {
    const door = doorList().find((d) => d.id === target.id);
    if (!door) return;
    if (isServiceDoorLatched(door) && yawObject.position.x <= door.x) return;
    emitHunterNoise(door.x, door.y, 8, "door");
    if (isDoorOpen(door)) {
      if (door.noClose) return;
      const blocked = doorCloseBlockReason(door);
      if (blocked) {
        playClick(); showMessage(blocked + ".");
        return;
      }
      if (door.isFront) state.frontDoorOpen = false;
      else state.doorsOpen[door.id] = false;
      playDoorCreak(Object.assign({}, door, { closing: true }));
      return;
    }
    if (door.isFront) {
      state.frontDoorOpen = true;
      playDoorCreak(door);
    } else if (door.locked && !(door.keyId && state.inventory[door.keyId]) && !(door.id === "apt2" && inApt2(yawObject.position.x, yawObject.position.z))) {
      playJingle();
      showMessage("Locked");
    } else {
      if (door.locked) playClick(); // key turning
      if (door.latchFromRoom) state.flags.groundServiceUnlatched = true;
      state.doorsOpen[door.id] = true;
      playDoorCreak(door);
      if (door.id === "hallDoor" && state.entity.mode === "idle") {
        state.entity.mode = "waiting";
        state.entity.timer = ENTITY_SPAWN_DELAY;
      }
    }
  } else if (target.type === "hotspot") {
    const h = HOTSPOTS.find((x) => x.id === target.id);
    if (h.finalGateLever) { pullFinalGate(); return; }
    if (h.finaleAxe) {
      if (!state.inventory.axe) {
        state.inventory.axe = true;
        equip("axe");
        showPickup("Fire Axe");
        buildWorld();
        saveRun();
      }
      return;
    }
    if (h.finalePhone) {
      if (finale?.mode === "downed") openDialogue("policeEnding");
      else if (state.flags.finaleOutcome === "kill") showMessage("The elevator is ready.");
      else showMessage("There's a dial tone. I need to stop John first.");
      return;
    }
    if (h.storageAlarm) { armStorageAlarm(); return; }
    if (h.storageExit) {
      if (!state.inventory.storageKey) showMessage("Locked. Search the body for a key.");
      else if (!storageExitIsClear()) showMessage("He's still out there. Hide or use the alarm.");
      else {
        state.flags.capturePhase = "escaped";
        delete state.flags.storagePatrol;
        closeCaptivityThreat();
        playClick();
        startTransition(CAPTIVITY.returnTo);
      }
      return;
    }
    if (h.serviceBell) { armServiceBell(); return; }
    if (h.intercom) {
      if (h.id === "line17" && atIntercom(h) && state.flags.lineCall && state.flags.tenantWaiting && !state.flags.tenantSafe && !state.flags.tenantRun) {
        signalTenant();
        return;
      }
      if (atIntercom(h) && !state.flags.lineCall) openDialogue(h.id);
      return;
    }
    if (h.tenant) {
      if (!state.flags.tenantWaiting) openDialogue("tenant17");
      else signalTenant();
      return;
    }
    if (h.rescueStair) {
      if (state.flags.tenantSafe) startTransition(h.to);
      else say("Service stairs. Someone has to unlock these from inside.", 2100);
      return;
    }
    if (h.upstairsTv) { armUpstairsTv(h); return; }
    if (h.lever !== undefined) {
      pullLever(h);
      return;
    }
    if (h.hide || h.storageCover) { enterHide(h); return; }
    if (h.id === "boards") {
      if (state.held === "axe") {
        state.flags.boardsChopped = true;
        playKnock();
        afterGameplay(playKnock, 220);
        afterGameplay(playKnock, 460);
        buildWorld();
      } else {
        playKnock();
        addLog("Nailed shut.");
      }
    } else if (h.id === "drawers") {
      const n = state.flags.drawers || 0;
      if (n >= 3) {
        if (state.inventory.staffKey) addLog("Nothing else.");
        else {
          state.inventory.staffKey = true;
          playClick();
          showPickup("Staff Key");
          buildWorld();
        }
      } else {
        state.flags.drawers = n + 1; playDrawerSound(false);
        emitHunterNoise(h.x, h.y, FURNITURE_OPEN_NOISE_RANGE, "container");
        addLog(["Rubber bands. A dead pager.", "Old menus and receipts.", "A brass key on a tag: STAFF."][n]);
        buildWorld();
      }
    } else if (h.id === "guestLog") {
      openPaper(GUEST_PAPER);
    } else if (h.id === "radio") {
      playStatic();
      afterGameplay(() => openPaper(RADIO_PAPER), 700);
    } else if (h.id === "breaker") {
      if (state.flags.powerOn) addLog("The power is on.");
      else flipPowerSwitch();
    } else if (h.exit) {
      const pt = PORTALS.find((p) => p.door === h.exit);
      playDoorCreak(DOORS.find((dr) => dr.id === h.exit));
      startTransition(pt.back);
    } else if (h.finaleExit) {
      if (state.flags.finaleOutcome === "kill") startEnding("kill");
    } else if (h.elevatorDown) {
      if (state.inventory.elevKey) startFinale(); // the second ride
      else {
        playDing();
        startTransition({ x: 10.5, y: 11.2, yaw: Math.PI }); // down to the lobby
      }
    } else if (h.lightSwitch) {
      playClick();
      if (state.flags.powerOn && !state.flags.apt2Light) {
        state.flags.apt2Light = true;
        buildWorld();
        startWindowRun();
      }
    } else if (h.board) {
      openPaper({ draw: drawStaffBoard });
    } else if (h.basementRoute) {
      openPaper({ draw: drawBasementRouteBoard });
    } else if (h.paper) {
      openPaper(h.paper);
    } else if (h.loot) {
      interactFurniture(h, target.lootKey);
    } else if (h.go) travel(h.go);
    else {
      playClick();
      showMessage(h.text);
    }
  } else if (target.type === "item") {
    collectItem(target.id);
    } else if (target.type === "npc") {
    openDialogue(target.id);
  }
}

function collectItem(id) {
  const item = ITEMS.find((it) => it.id === id);
  if (!item || state.inventory[id]) return;
  state.inventory[id] = true;
  if (!item.note) showPickup(item.name);
  if (item.note) openPaper(item);
  if (item.name === "Batteries") state.batteries += 1;
  if (item.can) { state.cans = (state.cans || 0) + 1; afterGameplay(() => hintOnce("throw", "Press " + kn("throw") + " to throw it. Noise draws things away."), 900); }
  if (id === "elevKey") afterGameplay(spawnGrinner, 1200); // the thing that guards the key wakes up
  if (id === "flashlight" || (id === "axe" && !state.held)) state.held = id;
  if (id === "flashlight") {
    state.inventory.hands = true; // empty hands, so there's always something to switch to
    afterGameplay(() => hintOnce("inv", kn("inv") + ": inventory   " + kn("flash") + ": flashlight   " + kn("switch") + ": switch item"), 900);
  }
  if (!item.hidden) buildWorld(); // remove the collected item's marker from the scene (hidden ones have none)
}

// ---- held items + inventory ---------------------------------------------------

const HELD_ORDER = ["flashlight", "axe", "hands"];
const HELD_NAMES = { flashlight: "Flashlight", axe: "Axe", hands: "Empty Hands" };

function equip(id) {
  if (state.hiding || state.flags.capturePhase === "bound") return;
  if (!state.inventory[id] || state.held === id) return;
  if (state.held === "flashlight") state.flashlightOn = false;
  state.held = id;
  playClick();
  tutorialCheck();
}

// Forced tutorial after the flashlight: open the inventory, switch away, switch back.
function tutorialCheck() {
  if (state.flags.tut === "switch1" && state.held !== "flashlight") state.flags.tut = "switch2";
  else if (state.flags.tut === "switch2" && state.held === "flashlight") state.flags.tut = null;
}

function cycleHeld() {
  const owned = HELD_ORDER.filter((id) => state.inventory[id]);
  if (owned.length < 2) return;
  const i = owned.indexOf(state.held);
  equip(owned[(i + 1) % owned.length]);
  if (state.phase === "inventory") renderInventory();
}

function renderInventory() {
  const hint = document.getElementById("inventory-hint");
  const tutorial = state.flags.tut;
  const switchKey = kn("switch");
  const close = document.getElementById("inventory-close-button");
  close.disabled = Boolean(tutorial);
  hint.textContent = tutorial === "switch1" ? "Equip Empty Hands or press " + switchKey + " to put the flashlight away."
    : tutorial === "switch2" ? "Equip the flashlight or press " + switchKey + " again. " + kn("flash") + " toggles its beam during play."
    : switchKey + " switches equipment. " + (boundKey("inv") === "tab" ? "Esc or I closes the inventory." : kn("inv") + " or Esc closes the inventory.");
  const equipment = document.getElementById("inventory-equipment");
  const supplies = document.getElementById("inventory-supplies");
  const keysList = document.getElementById("inventory-keys");
  const notes = document.getElementById("inventory-notes");
  const insideList = document.getElementById("inventory-list").contains(document.activeElement);
  [equipment, supplies, keysList, notes].forEach((section) => section.replaceChildren());
  const add = (section, name, btnLabel, onClick, disabled = false) => {
    const row = document.createElement("div");
    row.className = "inv-row";
    const span = document.createElement("span");
    span.textContent = name;
    row.appendChild(span);
    if (btnLabel) {
      const b = document.createElement("button");
      b.className = "choice-button";
      b.textContent = btnLabel;
      b.disabled = disabled;
      b.setAttribute("aria-label", btnLabel + " " + name);
      b.addEventListener("click", onClick);
      row.appendChild(b);
    }
    section.appendChild(row);
    return row;
  };
  HELD_ORDER.filter((id) => state.inventory[id]).forEach((id) => {
    const name = HELD_NAMES[id];
    const inHand = state.held === id;
    const row = add(equipment, name, inHand ? "In hand" : "Equip", () => { equip(id); renderInventory(); }, inHand || Boolean(state.hiding));
    row.classList.toggle("is-equipped", inHand);
  });
  if (state.inventory.flashlight) {
    const charge = document.createElement("div");
    charge.className = "inventory-charge";
    const meter = document.createElement("meter");
    meter.max = 100;
    meter.low = 25;
    meter.high = 50;
    meter.optimum = 100;
    meter.value = state.batteryLevel;
    meter.setAttribute("aria-label", "Flashlight charge");
    charge.append("Charge", meter, Math.round(state.batteryLevel) + "%");
    supplies.appendChild(charge);
  }
  if (state.cans > 0) add(supplies, `Tin cans \u00D7${state.cans}`);
  if (state.batteries > 0) {
    add(supplies, `Batteries \u00D7${state.batteries}`, "Use", () => {
      if (useBatteries()) renderInventory();
    }, !state.inventory.flashlight || state.batteryLevel >= 100 || Boolean(state.hiding));
  }
  const noteDate = (it) => { const m = /^(Sept|Oct)\s+(\d+)/.exec(it.paper || ""); return m ? (m[1] === "Oct" ? 100 : 0) + +m[2] : 0; }; // oldest first
  ITEMS.filter((it) => it.note && state.inventory[it.id]).sort((p, q) => noteDate(p) - noteDate(q)).forEach((it) => {
    add(notes, it.name, it.tape ? "Play" : "Read", () => openPaper(it));
  });
  if (state.inventory.staffKey) add(keysList, "Staff Key");
  ITEMS.filter((it) => (it.key || it.trinket) && state.inventory[it.id]).forEach((it) => add(keysList, it.name));
  const handles = ["handle0", "handle1", "handle2"].filter((id) => state.inventory[id]).length;
  if (handles) add(keysList, `Iron handles \u00D7${handles}`);
  [[equipment, "No equipment"], [supplies, "No supplies"], [keysList, "Nothing collected"], [notes, "Nothing collected"]].forEach(([section, label]) => {
    if (section.children.length) return;
    const empty = document.createElement("p");
    empty.className = "inventory-empty";
    empty.textContent = label;
    section.appendChild(empty);
  });
  renderKnown();
  if (insideList) focusInventory();
}

let pickupTimer = null;
function showPickup(name) {
  const el = document.getElementById("pickup-popup");
  el.textContent = name;
  el.classList.add("show");
  clearTimeout(pickupTimer);
  pickupTimer = setTimeout(() => el.classList.remove("show"), 2600);
}

function openReader(title, lines) {
  beginReading();
  document.getElementById("reader-title").textContent = title;
  document.getElementById("reader-body").textContent = lines.join("\n");
  document.getElementById("reader-overlay").classList.remove("hidden");
  document.getElementById("reader-close").focus();
}

// ---- tapes: a handheld screen with static, John's voice as a transcript that frays, and a hiss under it ----
let tapeRun = null;
let readerReturnToInventory = false;
function beginReading() {
  readerReturnToInventory = state.phase === "inventory";
  document.getElementById("inventory-overlay").classList.add("hidden");
  state.phase = "reading";
  clearMenuMovement();
  syncMenuState();
  if (document.pointerLockElement === renderer.domElement) document.exitPointerLock();
}
function stopTape() {
  if (!tapeRun) return;
  tapeRun.stop = true;
  try { tapeRun.nodes.forEach((n) => { try { n.stop && n.stop(); } catch (e) {} try { n.disconnect(); } catch (e) {} }); } catch (e) {}
  clearInterval(tapeRun.iv);
  tapeRun = null;
}
function playTape(it, canvas) {
  stopTape();
  canvas.width = 640; canvas.height = 480;
  const c = canvas.getContext("2d");
  const noise = document.createElement("canvas"); noise.width = 160; noise.height = 120;
  const nc = noise.getContext("2d"); const img = nc.createImageData(160, 120);
  const lines = (it.paper || "").replace(/[{}]/g, "").split("\n");
  const text = lines.join("\n");
  const g = Math.min(2, (it.sloppy || 0.5) + 0.3); // how badly the recording is coming apart
  const run = { stop: false, t0: performance.now(), nodes: [], iv: 0 };
  tapeRun = run;
  syncGameAudio();
  if (audioReady(true) && readerAudioBus) {
    const output = audioCtx.createGain();
    output.connect(readerAudioBus);
    const n = audioCtx.createBufferSource(), bp = audioCtx.createBiquadFilter(), gn = audioCtx.createGain();
    n.buffer = noiseBuf; n.loop = true; bp.type = "bandpass"; bp.frequency.value = 3200; bp.Q.value = 0.6; gn.gain.value = 0.05 + g * 0.02;
    n.connect(bp).connect(gn).connect(output); n.start();
    const hum = audioCtx.createOscillator(), hg = audioCtx.createGain();
    hum.type = "sawtooth"; hum.frequency.value = 50; hg.gain.value = 0.02; hum.connect(hg).connect(output); hum.start();
    run.nodes.push(n, hum, output);
    run.iv = setInterval(() => { if (Math.random() < 0.35 + g * 0.2) playWhisper(0.2 + g * 0.1, output); }, 2400);
  }
  const frame = () => {
    if (run.stop || document.getElementById("paper-overlay").classList.contains("hidden")) { if (!run.stop) stopTape(); return; }
    const t = (performance.now() - run.t0) / 1000;
    c.fillStyle = "#050806"; c.fillRect(0, 0, 640, 480);
    // the picture: a dark room, a slow shape
    const gr = c.createRadialGradient(320, 240, 20, 320, 240, 340); gr.addColorStop(0, "#1b2a22"); gr.addColorStop(1, "#020403");
    c.fillStyle = gr; c.fillRect(0, 0, 640, 480);
    // typed transcript, with letters going wrong as the tape degrades
    const shown = Math.min(text.length, Math.floor(t * 16));
    c.font = "bold 26px 'Courier New', monospace"; c.textBaseline = "top";
    let x = 50, y = 90; const junk = "#%&@?/\\01";
    for (let i = 0; i < shown; i++) {
      const ch = text[i];
      if (ch === "\n") { x = 50; y += 40; continue; }
      let out = ch;
      if (ch !== " " && Math.random() < 0.012 + g * 0.03) out = junk[Math.floor(Math.random() * junk.length)];
      const jx = (Math.random() - 0.5) * g * 3, jy = (Math.random() - 0.5) * g * 3;
      c.fillStyle = "rgba(200,255,214,0.88)"; c.fillText(out, x + jx, y + jy);
      x += 16;
    }
    // static, scanlines, tracking glitch
    for (let i = 0; i < img.data.length; i += 4) { const v = Math.random() * 255; img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255; }
    nc.putImageData(img, 0, 0);
    c.globalAlpha = 0.1 + g * 0.07 + (Math.random() < 0.05 ? 0.25 : 0); c.drawImage(noise, 0, 0, 640, 480); c.globalAlpha = 1;
    c.fillStyle = "rgba(0,0,0,0.28)"; for (let yy = 0; yy < 480; yy += 4) c.fillRect(0, yy, 640, 1.5);
    const by = (t * 90) % 560 - 40;
    c.fillStyle = "rgba(255,255,255,0.05)"; c.fillRect(0, by, 640, 24);
    if (Math.random() < 0.04 + g * 0.04) { const gy = Math.random() * 440; c.drawImage(canvas, 0, gy, 640, 18, (Math.random() - 0.5) * 60, gy, 640, 18); }
    // OSD
    c.font = "bold 22px 'Courier New', monospace"; c.fillStyle = "#e8e8e8";
    c.fillText("\u25B6 PLAY", 30, 24);
    const sec = Math.floor(t), mm = String(Math.floor(sec / 60)).padStart(2, "0"), ss = String(sec % 60).padStart(2, "0");
    c.fillText("03:" + mm + ":" + ss, 500, 24);
    if (Math.floor(t * 1.6) % 2 === 0) { c.fillStyle = "#d02a22"; c.beginPath(); c.arc(470, 36, 7, 0, 7); c.fill(); }
    c.fillStyle = "rgba(220,220,220,0.5)"; c.font = "18px 'Courier New', monospace"; c.fillText((it.name || "TAPE").toUpperCase(), 30, 446);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
// ---- John's journal: opens like a book, two pages at a time ----
let journalState = null;
function openJournal(it, pc) {
  pc.width = 1024; pc.height = 640;
  const imgs = it.pages.map((p) => { const c = document.createElement("canvas"); drawPaper(c, p.paper, p.sloppy, p.seed); return c; });
  journalState = { imgs, spread: 0, flip: null, pc, n: Math.ceil(imgs.length / 2) };
  drawJournal();
}
function drawJournal() {
  const s = journalState; if (!s) return;
  const ctx = s.pc.getContext("2d"), W = 512, H = 640;
  ctx.fillStyle = "#1a120c"; ctx.fillRect(0, 0, 1024, H);
  const L = (sp) => s.imgs[sp * 2], R = (sp) => s.imgs[sp * 2 + 1];
  const put = (img, x, w) => { if (img && w > 1) ctx.drawImage(img, 0, 0, W, H, x, 0, w, H); };
  const fl = s.flip;
  let shown = s.spread;
  if (!fl) { put(L(s.spread), 0, W); put(R(s.spread), W, W); }
  else {
    const a = fl.t, from = fl.from, to = fl.to; shown = a < 0.5 ? from : to;
    if (fl.dir > 0) { // right page lifts, folds over the spine, lands on the left
      put(L(from), 0, W); put(R(to), W, W);
      if (a < 0.5) { const w = W * Math.cos(a * Math.PI); put(R(from), W, w); ctx.fillStyle = "rgba(0,0,0," + 0.4 * a + ")"; ctx.fillRect(W, 0, w, H); }
      else { const w = W * Math.sin((a - 0.5) * Math.PI); put(L(to), W - w, w); ctx.fillStyle = "rgba(0,0,0," + 0.4 * (1 - a) + ")"; ctx.fillRect(W - w, 0, w, H); }
    } else { // left page lifts over to the right
      put(L(to), 0, W); put(R(from), W, W);
      if (a < 0.5) { const w = W * Math.cos(a * Math.PI); put(L(from), W - w, w); ctx.fillStyle = "rgba(0,0,0," + 0.4 * a + ")"; ctx.fillRect(W - w, 0, w, H); }
      else { const w = W * Math.sin((a - 0.5) * Math.PI); put(R(to), W, w); ctx.fillStyle = "rgba(0,0,0," + 0.4 * (1 - a) + ")"; ctx.fillRect(W, 0, w, H); }
    }
  }
  const sg = ctx.createLinearGradient(W - 26, 0, W + 26, 0); // the gutter
  sg.addColorStop(0, "rgba(0,0,0,0)"); sg.addColorStop(0.5, "rgba(0,0,0,0.5)"); sg.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = sg; ctx.fillRect(W - 26, 0, 52, H);
  ctx.fillStyle = "rgba(40,30,20,0.6)"; ctx.font = "16px serif"; ctx.textAlign = "center";
  ctx.fillText(shown * 2 + 1, W / 2 - 40, H - 14); if (R(shown)) ctx.fillText(shown * 2 + 2, W + W / 2 + 40, H - 14);
  ctx.font = "30px serif";
  if (shown > 0) ctx.fillText("\u2039", 22, H / 2);
  if (shown < s.n - 1) ctx.fillText("\u203a", 1024 - 22, H / 2);
}
function flipJournal(dir) {
  const s = journalState; if (!s || s.flip) return;
  const to = s.spread + dir;
  if (to < 0 || to >= s.n) return;
  s.flip = { t: 0, dir, from: s.spread, to };
  try { playScrape(); } catch (e) {}
  let last = performance.now();
  const step = (now) => {
    if (journalState !== s) return;
    s.flip.t += Math.min(0.05, (now - last) / 1000) / 0.6; last = now;
    if (s.flip.t >= 1) { s.spread = to; s.flip = null; drawJournal(); return; }
    drawJournal(); requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
document.getElementById("paper-canvas").addEventListener("click", (e) => {
  if (!journalState) return;
  const r = e.target.getBoundingClientRect();
  flipJournal(e.clientX - r.left > r.width / 2 ? 1 : -1);
  e.stopPropagation();
});

// ---- reach animation: your hand goes out and takes the thing; low things make you crouch ----
let reachDrop = 0, reachPitchApplied = 0;
function startReach(o) {
  if (state.reach) return;
  state.reach = { t: 0, dur: o.dur || 0.9, low: !!o.low, cb: o.cb, done: false, line: o.line, key: o.key };
  keys.clear();
  if (o.low) { try { playFootstep(false); } catch (e) {} }
}
function updateReach(dt) {
  camera.rotation.x -= reachPitchApplied; reachPitchApplied = 0;
  const r = state.reach;
  if (!r) { reachDrop += (0 - reachDrop) * Math.min(1, dt * 8); return; }
  keys.clear();
  r.t += dt;
  const ph = Math.min(1, r.t / r.dur);
  const u = ph < 0.5 ? ph / 0.5 : (1 - ph) / 0.5;
  const e = u * u * (3 - 2 * u);
  const crouchE = Math.min(1, Math.min(ph / 0.3, (1 - ph) / 0.3)); // down and back up around the grab
  reachDrop = r.low ? 0.72 * crouchE * crouchE * (3 - 2 * crouchE) : 0;
  reachPitchApplied = (r.low ? -0.62 : -0.07) * e;
  camera.rotation.x += reachPitchApplied;
  if (!r.done && ph >= 0.5) {
    r.done = true;
    if (r.cb) r.cb();
    if (r.line) maria(r.key, r.line);
  }
  if (r.t >= r.dur) state.reach = null;
}
// Maria thinks out loud, only the first time for each kind of thing
function maria(key, text) {
  if (!state.flags.said) state.flags.said = {};
  if (state.flags.said[key]) return;
  state.flags.said[key] = true;
  afterGameplay(() => { try { showMessage("\u201c" + text + "\u201d"); } catch (e) {} }, 350);
}
function reachFor(t) {
  if (t.type === "item") {
    const it = ITEMS.find((x) => x.id === t.id);
    if (!it) return null;
    const low = it.id === "axe" || /^handle\d$/.test(it.id) || (it.h !== undefined && it.h < 0.3);
    let line = null, key = null;
    if (it.name === "Batteries") { key = "bat"; line = "I can use these later."; }
    else if (it.key || /Key$/.test(it.name)) { key = "key"; line = "A key. There must be a lock for it."; }
    else if (it.id === "axe") { key = "axe"; line = "Heavy. I'll hold on to it."; }
    else if (/^handle\d$/.test(it.id)) { key = "handle"; line = "Some kind of handle."; }
    else if (it.id === "flashlight") { key = "light"; line = "Hopefully it still works."; }
    else if (it.journal) { key = "journal"; line = "John's handwriting."; }
    return { low, dur: 1.3, line, key };
  }
  if (t.type === "hotspot") {
    const h = HOTSPOTS.find((x) => x.id === t.id);
    if (!h || h.lever !== undefined || h.hide || h.exit || h.finaleExit || h.elevatorDown || h.go || h.loot || h.id === "boards" || h.id === "breaker") return null;
    return null;
  }
  return null;
}

// no frame round notes, tapes, the journal or the reader: just the page
(function(){ const st = document.createElement("style"); st.textContent = "#paper-canvas,#paper-overlay :not(button),#reader-overlay :not(button),#paper-overlay .dialogue-box,#reader-overlay .dialogue-box{border:0!important;box-shadow:none!important;outline:0!important;}"; document.head.appendChild(st); })();
function openPaper(it) {
  stopTape();
  beginReading();
  const pc = document.getElementById("paper-canvas");
  document.getElementById("paper-overlay").classList.remove("hidden");
  if (it.journal) openJournal(it, pc);
  else if (it.tape) playTape(it, pc);
  else {
    pc.width = 512; pc.height = 640;
    if (it.draw) it.draw(pc);
    else drawPaper(pc, it.paper, it.sloppy, it.seed);
  }
  document.getElementById("paper-close").focus();
}

function closeReader() {
  if (state.phase !== "reading") return;
  stopTape();
  journalState = null;
  document.getElementById("paper-overlay").classList.add("hidden");
  document.getElementById("reader-overlay").classList.add("hidden");
  if (readerReturnToInventory) {
    readerReturnToInventory = false;
    openInventory();
  } else {
    state.phase = "explore";
    clearMenuMovement();
    syncMenuState();
    renderer.domElement.requestPointerLock();
  }
}

document.getElementById("reader-close").addEventListener("click", closeReader);
document.getElementById("paper-close").addEventListener("click", closeReader);
if (document.fonts && document.fonts.load) document.fonts.load('40px "Reenie Beanie"');


// ---- the story pulls: an opening beat, a goal that says where to look next, and a small surprise at each floor change ----
let sayTimer = null, openingSeen = false;
function say(text, ms) { // Maria thinking out loud, a line at the bottom of the screen
  const el = document.getElementById("caption");
  el.textContent = text; el.style.opacity = "1";
  clearTimeout(sayTimer);
  sayTimer = setTimeout(() => { el.style.opacity = "0"; }, ms || 3200);
}
function runOpening() {
  if (openingSeen) return;
  openingSeen = true;
  const at = (ms, fn) => afterGameplay(() => { if (state.phase === "explore") fn(); }, ms);
  at(9500, () => { try { playMusicBox(); } catch (e) {} });
  at(15500, () => { try { playScrape(); } catch (e) {} });
}

function closeCaptivityThreat() {
  state.entity.mode = "gone";
  state.entity.timer = 12;
  state.entity.closeFor = 0;
  state.hunterNoise = null;
  state.distract = null;
  setFear(0);
}

function beginCaptivity() {
  const p = yawObject.position;
  state.flags.capturePhase = "bound";
  state.flags.chairMoves = 0;
  delete state.flags.storagePatrol;
  state.reach = null;
  state.swing = null;
  closeCaptivityThreat();
  playHumanStep(p.x + Math.sin(yawObject.rotation.y), p.z + Math.cos(yawObject.rotation.y));
  playBang();
  joltCamera(1.25);
  startTransition(CAPTIVITY.start);
}

function rockCaptivityChair() {
  if (!inStorageRoom(yawObject.position.x, yawObject.position.z)) return;
  state.flags.chairMoves = (state.flags.chairMoves || 0) + 1;
  playWoodCrack();
  joltCamera(0.35);
  if (state.flags.chairMoves < 3) {
    if (state.flags.chairMoves === 1) {
      say("Footsteps. He's moving away from the door.", 2300);
      afterGameplay(() => playHumanStep(1.1, 4.3), 280);
      afterGameplay(() => playHumanStep(1.7, 6.1, 0.6), 810);
    }
    return;
  }
  state.flags.capturePhase = "free";
  startStoragePatrol("I'm loose. Search the body. There's a locker and an alarm.");
  saveRun();
}

const STORAGE_APPROACH_SECONDS = 8.5;
const STORAGE_SEARCH_SECONDS = 4.3;
const STORAGE_CLEAR_SECONDS = 13;

function startStoragePatrol(message) {
  state.flags.storagePatrol = { stage: "approach", left: STORAGE_APPROACH_SECONDS, nextStep: 0, exposure: 0, ringIn: 0, diverted: false, warned: false };
  if (message) say(message, 3200);
  return state.flags.storagePatrol;
}

function storageExitIsClear() {
  return state.flags.capturePhase === "free" && state.flags.storagePatrol?.stage === "clear";
}

function armStorageAlarm() {
  if (state.flags.capturePhase !== "free") return;
  const patrol = state.flags.storagePatrol || startStoragePatrol();
  if (patrol.ringIn > 0) return;
  if (patrol.stage === "clear") {
    showMessage("The passage is clear. Time to go.");
    return;
  }
  patrol.ringIn = 2.3;
  playClick();
  say("It'll ring in the side passage. Get to the door.", 2400);
}

function clearStoragePassage(patrol, diverted) {
  patrol.stage = "clear";
  patrol.left = STORAGE_CLEAR_SECONDS;
  patrol.nextStep = 0;
  patrol.exposure = 0;
  patrol.ringIn = 0;
  patrol.diverted = diverted;
  say(diverted ? "The alarm drew him away. Get out." : "His footsteps are fading. Get out while it's clear.", 3200);
}

function updateStoragePatrol(dt) {
  if (state.phase !== "explore" || state.transition || !inStorageRoom(yawObject.position.x, yawObject.position.z)) return;
  if (state.flags.capturePhase !== "free") return;
  let patrol = state.flags.storagePatrol || startStoragePatrol("Find the key. Use the locker or the alarm when the footsteps return.");

  patrol.left -= dt;
  if (patrol.ringIn > 0) {
    patrol.ringIn = Math.max(0, patrol.ringIn - dt);
    if (patrol.ringIn === 0) {
      playCanRoll(3.9, 5.0);
      clearStoragePassage(patrol, true);
    }
  }
  if (patrol.stage === "approach" && patrol.left <= 0) {
    Object.assign(patrol, { stage: "search", left: STORAGE_SEARCH_SECONDS, nextStep: 0, exposure: 0 });
    playDoorCreak({ creak: 0.4, creakGain: 0.7, creakTone: 1050, noLayers: true });
    say("The handle is turning.", 1800);
  }
  if (patrol.stage === "search") {
    patrol.exposure = state.hiding ? 0 : patrol.exposure + dt;
    if (patrol.exposure >= 2.35) {
      startStoragePatrol(state.inventory.storageKey ? "He found me. I still have the key." : "He found me. I need the locker or the alarm.");
      clearMenuMovement();
      state.swing = null;
      playBang();
      joltCamera(1.0);
      startTransition(CAPTIVITY.start);
      return;
    }
    if (patrol.left <= 0) clearStoragePassage(patrol, false);
  } else if (patrol.stage === "clear" && patrol.left <= 0) {
    patrol = startStoragePatrol("Footsteps again. He's coming back.");
    patrol.warned = true;
  }
  if (patrol.stage === "approach" && patrol.left <= 4 && !patrol.warned) {
    patrol.warned = true;
    say("Boots in the passage. Hide or set the alarm.", 3000);
  }

  patrol.nextStep -= dt;
  if (patrol.nextStep <= 0) {
    const exit = CAPTIVITY.exit;
    if (patrol.stage === "approach") {
      playHumanStep(exit.x, exit.z + 0.48 + patrol.left * 0.51, 1.25);
      patrol.nextStep = 0.59;
    } else if (patrol.stage === "search") {
      playHumanStep(exit.x + Math.sin(patrol.left * 1.4) * 0.55, exit.z + 0.35, 1.35);
      patrol.nextStep = 0.84;
    } else {
      const timeAway = STORAGE_CLEAR_SECONDS - patrol.left;
      if (timeAway < 3) playHumanStep(exit.x + (patrol.diverted ? timeAway * 0.8 : 0), exit.z + 0.55 + timeAway * 1.45, 1.0);
      patrol.nextStep = 0.62;
    }
  }

  const searching = patrol.stage === "search";
  entityTension = searching ? 0.6 : patrol.stage === "approach" ? 0.35 * (1 - patrol.left / STORAGE_APPROACH_SECONDS) : 0;
  setFear(entityTension * (state.hiding ? 0.22 : 0.6));
  if (storageSet) {
    const gap = searching ? 0.12 + 0.065 * Math.sin(patrol.left * 3.6) : 0;
    storageSet.hinge.rotation.y += (gap - storageSet.hinge.rotation.y) * Math.min(1, dt * 9);
    storageSet.doorLight.intensity = searching ? 0.24 + 0.14 * Math.sin(patrol.left * 3.6) : 1.9;
    storageSet.light.intensity = searching ? 6.6 : 9;
    storageSet.dial.material.color.setHex(patrol.ringIn > 0 ? 0xdc8960 : 0xc6a77a);
  }
}

function updateStory(dt) {
  if (state.phase !== "explore" || state.transition || state.hiding) return;
  const p = yawObject.position;
  if (inStorageRoom(p.x, p.z)) return;
  if (!state.flags.capturePhase && state.inventory.johnKey && p.x >= 5 && p.x < 8.1 && p.z >= 5.05 && p.z < 7.1) {
    beginCaptivity();
    return;
  }
  // Preserve the one-time window scare without a switch competing with the exit.
  if (state.flags.powerOn && inApt2(yawObject.position.x, yawObject.position.z) && !state.flags.apt2Light) {
    state.flags.apt2Light = true;
    startWindowRun();
  }
  const lvl = levelOf(yawObject.position.x);
  if (lvl === 2 && yawObject.position.z < 13 && state.settings.showPrompts) {
    if (!state.flags.powerOn) hintOnce("basementIntake", "MAIN BREAKER first. Read the maintenance route beside the stairs.");
    else if (state.flags.gateOpen) hintOnce("basementArchive", "The ARCHIVE gate is open. Find John's recording and the B key.");
    else if ([0, 1, 2].every(i => state.inventory["handle" + i])) hintOnce("basementStations", "Follow the numbered lines: 1 PUMPS, 2 HEAT RETURN, 3 PURGE.");
    else hintOnce("basementHandles", "Power is back. Find three handles: one in the ground hall, two upstairs.");
  }
  if (!state.flags.arrived) state.flags.arrived = {};
  if (lvl > 0 && !state.flags.arrived[lvl]) {
    state.flags.arrived[lvl] = true;
    if (lvl === 1) afterGameplay(() => { if (state.phase !== "explore") return; try { playBang(); } catch (e) {} say("That wasn't me.", 2600); markScare(); }, 3500);
    else afterGameplay(() => { if (state.phase !== "explore") return; try { playMusicBox(); } catch (e) {} say("It's warm down here.", 3000); }, 3500);
  }
}
function currentGoal() {
  const f = state.flags, inv = state.inventory, ar = f.arrived || {};
  if (f.capturePhase === "bound") return "Rock the chair to get loose.";
  if (f.capturePhase === "free") return inv.storageKey
    ? "Hide or use the wind-up alarm. Unlock the door once his footsteps move away."
    : "Search the body for the key. Use the locker or alarm when the footsteps return.";
  if (f.finaleOutcome === "kill") return "Return to the elevator.";
  if (f.finale && finale?.mode === "downed") return "Call the police from the emergency phone or confront John.";
  if (f.finale && !inv.axe) return "Take the fire axe by the elevator.";
  if (f.finale && johnFightActive()) return "Dodge John's rush, then swing while he recovers. The flashlight can interrupt him.";
  if (f.finale) return "Follow the sound toward the work light.";
  if (!inv.flashlight) return "It's too dark to go on without a light.";
  if (!inv.staffKey) return "I need a way further into the building.";
  if (!inv.johnKey) return "John's door is locked. His key is somewhere in here.";
  if (!f.powerOn) return levelOf(yawObject.position.x) === 2 ? "Restore MAIN POWER beside the intake workbench. The maintenance route is by the stairs." : "The building has no power. John kept writing about the cellar.";
  if (!inv.elevKey) {
    const count = [0, 1, 2].filter(i => inv["handle" + i]).length;
    if (count < 3) return "Find the service handles (" + count + "/3): one in the ground-floor hall, two in upstairs rooms. Then return to the basement.";
    if (f.gateOpen) return "The ARCHIVE gate is open. John's recording and the B key are on the desk inside.";
    const step = BASEMENT_ROUTE.steps[(f.leverSeq || []).length];
    return "Basement service route: " + step.number + " " + step.name + ". " + ((f.leverFit || []).includes(step.lever) ? "Pull its fitted handle." : "Fit a handle, then pull it.");
  }
  if (!inv.nestNote && levelOf(yawObject.position.x) === 2 && yawObject.position.z < 13) return "John's last recording is beside the key. Then follow EXIT to the stairs and return to the lobby lift.";
  return "Take the B key to the lobby elevator's lower stop. Follow EXIT to the stairs.";
}
const CLUE_LINES = [
  ["nSep2", "John left me his key, and said a thing was hidden under his bed."],
  ["tenantStatement", "One tenant heard a dragging boot and three knocks before the attack."],
  ["maintenanceSlip", "The last blackout was deliberate."],
  ["elevatorRecord", "Someone from Unit 4 signed out the key for the lower lift."],
  ["storageNote", "The storage room was used before I woke there. Its spare key leads back to reception."],
  ["johnJournal", "His journal: something walks the halls at night, wearing his coat. The last page is two weeks old."],
  ["nSep25", "In the dark it is fast. In the light it only watches."],
  ["tapeUp", "The lift opens by itself. Something followed him up."],
  ["note5", "He followed it down to the cellar. The boiler is warm, and it breathes."],
  ["tapeDown", "The pale tall husk can lunge. Light interrupts it; the axe buys time; breaking sight lets me leave quietly."],
  ["nestNote", "They were people once. The light hurts them."],
];
function renderKnown() {
  document.getElementById("inventory-goal").textContent = currentGoal();
  const list = document.getElementById("inventory-known");
  list.replaceChildren();
  CLUE_LINES.filter(([id]) => state.inventory[id]).forEach(([, line]) => {
    const entry = document.createElement("li");
    entry.textContent = line;
    list.appendChild(entry);
  });
  document.getElementById("inventory-clues").classList.toggle("hidden", !list.children.length);
}

function focusInventory() {
  const button = state.flags.tut && document.querySelector("#inventory-equipment button:not(:disabled)");
  (button || document.getElementById("inventory-title")).focus({ preventScroll: true });
}
function openInventory() {
  if (state.phase !== "explore" && state.phase !== "reading") return;
  if (state.flags.capturePhase === "bound") return;
  if (state.flags.tut === "open") state.flags.tut = "switch1";
  state.phase = "inventory";
  clearMenuMovement();
  syncMenuState();
  renderInventory();
  document.getElementById("inventory-overlay").classList.remove("hidden");
  focusInventory();
  if (document.pointerLockElement === renderer.domElement) document.exitPointerLock();
}

function closeInventory() {
  if (state.phase !== "inventory" || state.flags.tut) return;
  document.getElementById("inventory-overlay").classList.add("hidden");
  state.phase = "explore";
  clearMenuMovement();
  syncMenuState();
  renderer.domElement.requestPointerLock();
}
document.getElementById("inventory-close-button").addEventListener("click", closeInventory);

// ---- keyboard input -----------------------------------------------------------

window.addEventListener("keydown", (e) => {
  if (rebindAction) { captureRebind(e); return; }
  const key = canonKey(e.key.toLowerCase());
  if (state.phase === "breaker") {
    if (key >= "1" && key <= "5") pressBreaker(+key - 1);
    return;
  }

  if (key === "escape") {
    if (e.repeat) return;
    if (state.activeNpc) {
      closeDialogue();
    } else if (state.phase === "explore") {
      openPauseMenu();
    } else if (state.phase === "paused") {
      closePauseMenu();
    } else if (state.phase === "inventory") {
      if (!state.flags.tut) closeInventory();
    } else if (state.phase === "reading") {
      closeReader();
    } else if (state.phase === "settings") {
      document.getElementById("settings-back-button").click();
    }
    return;
  }

  const inventoryKey = key === "tab" || key === "i";
  if (inventoryKey && state.phase === "explore" && !state.activeNpc) {
    e.preventDefault();
    if (!e.repeat) openInventory();
    return;
  }
  if (inventoryKey && state.phase === "inventory" && e.key !== "Tab") {
    e.preventDefault();
    if (!e.repeat) closeInventory();
    return;
  }
  if (state.phase === "reading") {
    if (journalState && (key === "arrowright" || key === "d")) flipJournal(1);
    else if (journalState && (key === "arrowleft" || key === "a")) flipJournal(-1);
    else if (key === "e") closeReader();
    return;
  }
  if (state.phase === "inventory") {
    if (key === "capslock") {
      e.preventDefault();
      cycleHeld();
    }
    return;
  }
  if (state.phase !== "explore") return;
  if (key === "capslock") {
    e.preventDefault();
    cycleHeld();
    return;
  }
  if (["arrowup", "arrowdown", "arrowleft", "arrowright", "w", "a", "s", "d", "shift", "c"].includes(key)) {
    e.preventDefault();
    keys.add(key);
  }
  if (key === "e" && !e.repeat) beginDoorPress("key");
  if (key === "f") toggleFlashlight();
  if (key === "r" && !e.repeat && state.phase === "explore") useBatteries();
  if (key === "g" && !e.repeat && state.phase === "explore") throwCan();
});

window.addEventListener("blur", () => { doorPress = null; keys.clear(); });
window.addEventListener("keyup", (e) => {
  if (canonKey(e.key.toLowerCase()) === "e") endDoorPress("key");
  keys.delete(canonKey(e.key.toLowerCase()));
});

// ---- dialogue ----------------------------------------------------------------

function openDialogue(npcId) {
  state.activeNpc = npcId;
  state.dialogueNode = "start";
  document.getElementById("dialogue-overlay").classList.remove("hidden");
  renderDialogue();
  if (document.pointerLockElement === renderer.domElement) {
    document.exitPointerLock();
  }
}

function closeDialogue() {
  state.activeNpc = null;
  document.getElementById("dialogue-overlay").classList.add("hidden");
  renderer.domElement.requestPointerLock();
}

function passesFlagReq(choice) {
  if (!choice.requiresFlag) return true;
  return !!state.flags[choice.requiresFlag];
}

function renderDialogue() {
  const tree = DIALOGUES[state.activeNpc];
  const node = tree[state.dialogueNode];
  document.getElementById("dialogue-speaker").textContent = node.speaker;
  document.getElementById("dialogue-text").textContent = node.text;
  const choicesEl = document.getElementById("dialogue-choices");
  choicesEl.innerHTML = "";
  node.choices.filter(passesFlagReq).forEach((choice) => {
    const btn = document.createElement("button");
    btn.className = "choice-button";
    btn.textContent = choice.label;
    btn.addEventListener("click", () => chooseDialogueOption(choice));
    choicesEl.appendChild(btn);
  });
  choicesEl.firstElementChild?.focus();
}

function chooseDialogueOption(choice) {
  if (choice.pulses) {
    const source = INTERCOMS.find(line => line.id === state.activeNpc);
    if (!source) return;
    closeDialogue();
    if (state.flags.lineCall || !atIntercom(source)) return;
    const receiver = INTERCOMS.find(line => line.marks === choice.pulses);
    state.flags.lineCall = { receiver: receiver.id, age: 0, phase: "ring", hold: 0 };
    say(source === receiver ? "That was this room. The other button calls across the hall."
      : "The receiver clicks. Across the hall, the other line picks up.", 2300);
    return;
  }
  if (choice.finaleOutcome) {
    resolveFinaleChoice(choice.finaleOutcome);
    return;
  }
  if (choice.setFlags) {
    state.flags = { ...state.flags, ...choice.setFlags };
  }
  addLog(`You: "${choice.label}"`);
  if (!choice.next) {
    closeDialogue();
    return;
  }
  state.dialogueNode = choice.next;
  renderDialogue();
}

document.getElementById("dialogue-exit").addEventListener("click", closeDialogue);

// ---- the presence ---------------------------------------------------------------
// Something walks the building (it can't pass walls or closed doors). In the dark it
// closes in, faster the longer you stay there. Light on but not on it: it hangs back.
// Light on it: it recoils. Switching the power on drives it out for good.

const ENTITY_SPAWN_DELAY = 8; // seconds after the hall door opens
const ENTITY_SPEED_DARK = 1.3; // how fast it creeps when you've only just lost the light
const ENTITY_SPEED_RUSH = 3.65; // above walking speed, below a rested sprint
const ENTITY_DARK_RAMP = 7; // seconds in the dark to reach full rush
const ENTITY_SPEED_WATCHING = 0.25;
const ENTITY_CHASE_SPEED = 3.9; // when it sees you it RUNS: faster than your walk (2.6), slower than your sprint (4.2)
const ENTITY_SIGHT = 16;
const ENTITY_RECOIL_SPEED = 0.9; // m/s it backs away while the beam is on it
const ENTITY_STARE_LIMIT = 10; // seconds of staring (light on it) before it gives up and vanishes
const ENTITY_CATCH_DIST = 0.85;
const ENTITY_BEAM_COS = 0.96; // matches the small beam (about 16 degrees)
const ENTITY_BEAM_RANGE = 9;
const ENTITY_SPAWNS_BY_LEVEL = [
  [[3.0, 10.5], [8.5, 11.5], [6.5, 12.0], [2.0, 12.0], [9.5, 8.0], [7.5, 5.5], [12.5, 7.0], [17.5, 7.0]], // ground floor
  [[27.5, 6.5], [33.5, 6.5], [39.5, 6.5], [44.0, 6.5], [35.5, 5.5], [30.5, 7.5], [41.5, 5.5], [25.5, 5.5]], // second floor corridor
  [[52.5, 3.5], [56.5, 3.5], [51.5, 9.5], [53.0, 10.8], [51.5, 3.0]], // basement
];
const ENTITY_SPAWNS = ENTITY_SPAWNS_BY_LEVEL[0];
// 0 = ground floor, 1 = second floor, 2 = basement (they sit side by side on the map)
function levelOf(x) {
  return x < 21 ? 0 : x < 46 ? 1 : 2;
}

// ---- the model: a tall, starved figure in a ragged coat, hunched, arms to its knees ----
const entityGroup = new THREE.Group();
const entityParts = {};
// ---- the creature: a pale, starved crawler with two screaming faces and long black-clawed limbs ----
function makeSkinTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const x = c.getContext("2d");
  x.fillStyle = "#b9b8ae";
  x.fillRect(0, 0, 256, 256);
  const blot = (n, rgb, a0, a1, r0, r1) => {
    for (let i = 0; i < n; i++) {
      const px = Math.random() * 256, py = Math.random() * 256, r = r0 + Math.random() * (r1 - r0);
      const gr = x.createRadialGradient(px, py, 0, px, py, r);
      const a = a0 + Math.random() * (a1 - a0);
      gr.addColorStop(0, "rgba(" + rgb + "," + a + ")");
      gr.addColorStop(1, "rgba(" + rgb + ",0)");
      x.fillStyle = gr;
      x.fillRect(px - r, py - r, r * 2, r * 2);
    }
  };
  blot(60, "60,60,58", 0.05, 0.16, 10, 36); // mottled grey
  blot(16, "100,70,90", 0.08, 0.18, 8, 26); // bruising
  blot(30, "225,225,215", 0.06, 0.14, 8, 28); // dry, bleached patches
  blot(12, "20,18,16", 0.12, 0.26, 4, 14); // grime
  x.lineWidth = 1;
  for (let i = 0; i < 26; i++) { // veins
    x.strokeStyle = "rgba(70,84,104," + (0.18 + Math.random() * 0.2) + ")";
    x.beginPath();
    let px = Math.random() * 256, py = Math.random() * 256;
    x.moveTo(px, py);
    for (let k = 0; k < 4; k++) { px += (Math.random() - 0.5) * 50; py += (Math.random() - 0.5) * 50; x.quadraticCurveTo(px + (Math.random() - 0.5) * 30, py + (Math.random() - 0.5) * 30, px, py); }
    x.stroke();
  }
  for (let i = 0; i < 400; i++) { x.fillStyle = "rgba(0,0,0," + Math.random() * 0.05 + ")"; x.fillRect(Math.random() * 256, Math.random() * 256, 1 + Math.random() * 2, 1 + Math.random() * 2); } // pores
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}
let creatureSkinTex = null;
function makeCreature(s) {
  const grp = new THREE.Group();
  const body = new THREE.Group();
  grp.add(body);
  if (!creatureSkinTex) creatureSkinTex = makeSkinTexture();
  const skin = new THREE.MeshStandardMaterial({ color: 0x8e8c84, map: creatureSkinTex, bumpMap: creatureSkinTex, bumpScale: 2.2, roughness: 0.62, metalness: 0.0 });
  // a cold rim of light so its outline reads against the dark, even where the beam doesn't reach
  skin.onBeforeCompile = (sh) => {
    sh.fragmentShader = sh.fragmentShader.replace(
      "#include <emissivemap_fragment>",
      "#include <emissivemap_fragment>\n float rimF = pow(1.0 - saturate(dot(normalize(vNormal), normalize(vViewPosition))), 2.6);\n totalEmissiveRadiance += vec3(0.30, 0.42, 0.62) * rimF * 0.4;"
    );
  };
  skin.customProgramCacheKey = () => "creatureRim";
  const dark = new THREE.MeshStandardMaterial({ color: 0x0c0c0e, roughness: 0.45, metalness: 0.2 });
  const flesh = new THREE.MeshStandardMaterial({ color: 0x7a6a68, map: creatureSkinTex, roughness: 0.7 });
  const black = new THREE.MeshBasicMaterial({ color: 0x000000 });
  const ell = (rx, ry, rz, mat, x, y, z, parent, seg) => {
    const m = new THREE.Mesh(new THREE.SphereGeometry(1, seg || 16, Math.max(8, (seg || 16) - 4)), mat);
    m.scale.set(rx, ry, rz);
    m.position.set(x, y, z);
    parent.add(m);
    return m;
  };
  const cyl = (rt, rb, len, mat, x, y, z, parent) => {
    const m = new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, len, 8), mat);
    m.position.set(x, y, z);
    parent.add(m);
    return m;
  };
  // torso: ribby, with a ridge of spine down the back
  ell(0.2 * s, 0.17 * s, 0.5 * s, skin, 0, 0.72 * s, 0, body, 20);
  for (let i = 0; i < 7; i++) {
    const z = -0.34 + i * 0.115;
    const f = Math.sqrt(Math.max(0.05, 1 - Math.pow(z / 0.5, 2)));
    const rib = new THREE.Mesh(new THREE.TorusGeometry(1, 0.05, 6, 18), flesh);
    rib.scale.set(0.205 * f * s, 0.175 * f * s, 1);
    rib.position.set(0, 0.72 * s, z * s);
    body.add(rib);
    const sp = new THREE.Mesh(new THREE.ConeGeometry(0.022 * s, 0.075 * s, 6), skin);
    sp.position.set(0, (0.72 + 0.175 * f) * s, z * s);
    body.add(sp);
  }
  // four long limbs, elbows up high like a spider's
  const limbs = [];
  [[-1, 0.32], [1, 0.32], [-1, -0.3], [1, -0.3]].forEach(([side, z]) => {
    const shoulder = new THREE.Group();
    shoulder.position.set(side * 0.17 * s, 0.74 * s, z * s);
    shoulder.rotation.z = side * 2.2;
    body.add(shoulder);
    ell(0.06 * s, 0.06 * s, 0.06 * s, skin, 0, 0, 0, shoulder, 10);
    cyl(0.04 * s, 0.028 * s, 0.55 * s, skin, 0, -0.275 * s, 0, shoulder);
    const elbow = new THREE.Group();
    elbow.position.set(0, -0.55 * s, 0);
    elbow.rotation.z = -side * 1.95;
    shoulder.add(elbow);
    ell(0.042 * s, 0.042 * s, 0.042 * s, skin, 0, 0, 0, elbow, 10);
    cyl(0.026 * s, 0.014 * s, 0.95 * s, skin, 0, -0.475 * s, 0, elbow);
    const hand = new THREE.Group();
    hand.position.set(0, -0.95 * s, 0);
    hand.rotation.x = -0.7;
    elbow.add(hand);
    ell(0.05 * s, 0.025 * s, 0.06 * s, dark, 0, 0, 0.03 * s, hand, 10);
    for (let f = 0; f < 5; f++) { // long, black, double-jointed fingers
      const fg = new THREE.Group();
      fg.position.set((f - 2) * 0.022 * s, -0.01 * s, 0.07 * s);
      fg.rotation.z = (f - 2) * 0.2;
      fg.rotation.x = -0.25;
      hand.add(fg);
      cyl(0.009 * s, 0.007 * s, 0.1 * s, dark, 0, -0.05 * s, 0, fg);
      const tip = new THREE.Group();
      tip.position.set(0, -0.1 * s, 0);
      tip.rotation.x = -0.6;
      fg.add(tip);
      const claw = new THREE.Mesh(new THREE.ConeGeometry(0.008 * s, 0.16 * s, 6), dark);
      claw.position.y = -0.08 * s;
      claw.rotation.x = Math.PI;
      tip.add(claw);
    }
    limbs.push({ shoulder, elbow, hand, side, front: z > 0 });
  });
  // two heads on stalks, mouths stretched in a scream
  const heads = [];
  [[-0.1, 0.78, 0.55, 0.07, 1.0], [0.19, 0.92, 0.42, -0.22, 1.12]].forEach(([x, y, z, tilt, k]) => {
    const neck = cyl(0.04 * s, 0.05 * s, 0.4 * s, skin, x * 0.6 * s, (y - 0.05) * s, (z - 0.2) * s, body);
    neck.rotation.x = Math.PI / 2 - 0.12;
    const g = new THREE.Group();
    g.position.set(x * s, y * s, z * s);
    g.rotation.z = tilt;
    g.rotation.x = 0.35;
    body.add(g);
    const K = s * k;
    ell(0.1 * K, 0.14 * K, 0.11 * K, skin, 0, 0, 0, g, 22);
    [-1, 1].forEach((sd) => ell(0.03 * K, 0.025 * K, 0.03 * K, skin, sd * 0.062 * K, -0.02 * K, 0.075 * K, g, 10)); // cheekbones
    ell(0.09 * K, 0.018 * K, 0.04 * K, flesh, 0, 0.07 * K, 0.088 * K, g, 10); // heavy brow
    [-0.042, 0.042].forEach((ex) => {
      ell(0.03 * K, 0.04 * K, 0.025 * K, black, ex * K, 0.035 * K, 0.092 * K, g, 12); // deep, empty sockets
      const tear = new THREE.Mesh(new THREE.BoxGeometry(0.008 * K, 0.1 * K, 0.006 * K), black);
      tear.position.set(ex * 1.15 * K, -0.04 * K, 0.1 * K);
      g.add(tear);
    });
    [-0.012, 0.012].forEach((nx) => ell(0.006 * K, 0.012 * K, 0.006 * K, black, nx * K, -0.02 * K, 0.108 * K, g, 6));
    const jaw = new THREE.Group();
    jaw.position.set(0, -0.06 * K, 0.03 * K);
    g.add(jaw);
    const mouth = ell(0.05 * K, 0.075 * K, 0.03 * K, black, 0, -0.04 * K, 0.07 * K, jaw, 14);
    const lips = new THREE.Mesh(new THREE.TorusGeometry(1, 0.2, 6, 16), flesh);
    lips.scale.set(0.055 * K, 0.08 * K, 0.05 * K);
    lips.position.set(0, -0.04 * K, 0.085 * K);
    jaw.add(lips);
    ell(0.07 * K, 0.04 * K, 0.06 * K, skin, 0, -0.12 * K, 0.025 * K, jaw, 12);
    heads.push({ g, jaw, mouth, tilt, mouthHeight: mouth.scale.y });
  });
  grp.userData = { body, limbs, heads, skin, size: s };
  return grp;
}

const creatureDown = new THREE.Vector3(0, -1, 0);
const creatureWristAxis = new THREE.Vector3(1, 0, 0);
const creatureStepOffsets = [0, 0.5, 0.54, 0.04];
const creatureBodyInverse = new THREE.Matrix4();
const creatureReach = new THREE.Vector3();
const creatureBend = new THREE.Vector3();
const creatureUpper = new THREE.Vector3();
const creatureLower = new THREE.Vector3();
const creatureJointInverse = new THREE.Quaternion();
const creatureWristPose = new THREE.Quaternion();

// Solve both limb segments toward a wrist target in the creature's root space.
// Keeping the target outside the torso lets the elbows stay raised during a planted step.
function poseCreatureLimb(limb, x, y, z, wristPitch) {
  const { shoulder, elbow, hand, side } = limb;
  const upperLength = -elbow.position.y;
  const lowerLength = -hand.position.y;
  creatureReach.set(x, y, z).applyMatrix4(creatureBodyInverse).sub(shoulder.position);
  const distance = THREE.MathUtils.clamp(creatureReach.length(), lowerLength - upperLength + 0.001, upperLength + lowerLength - 0.001);
  creatureReach.normalize();
  creatureBend.set(side, 0.55, 0);
  creatureBend.addScaledVector(creatureReach, -creatureBend.dot(creatureReach)).normalize();
  const along = (distance * distance + upperLength * upperLength - lowerLength * lowerLength) / (2 * distance);
  const lift = Math.sqrt(Math.max(0, upperLength * upperLength - along * along));
  creatureUpper.copy(creatureReach).multiplyScalar(along).addScaledVector(creatureBend, lift);
  creatureLower.copy(creatureReach).multiplyScalar(distance).sub(creatureUpper);
  shoulder.quaternion.setFromUnitVectors(creatureDown, creatureUpper.normalize());
  creatureJointInverse.copy(shoulder.quaternion).invert();
  elbow.quaternion.setFromUnitVectors(creatureDown, creatureLower.normalize()).premultiply(creatureJointInverse);
  creatureWristPose.setFromAxisAngle(creatureWristAxis, wristPitch);
  hand.quaternion.copy(elbow.quaternion).invert().multiply(creatureJointInverse).multiply(creatureWristPose);
}

function animateCreature(c, t, speed, near, frozen, windup = 0, scanning = false) {
  if (c && c.toon) return animateToon(c, t, Math.abs(speed), near, frozen);
  if (!c || !c.limbs) return;
  const dt = c.lastT === undefined ? 0 : Math.max(0, Math.min(0.1, t - c.lastT));
  c.lastT = t;
  const pace = Math.abs(speed);
  const s = c.size;
  const strideDistance = 1.7 * s;
  c.gait = THREE.MathUtils.euclideanModulo((c.gait || 0) + speed * dt / strideDistance, 1);
  const blend = 1 - Math.exp(-dt * 11);
  c.stride = THREE.MathUtils.lerp(c.stride || 0, Math.min(1, pace / 0.65), blend);
  c.guard = THREE.MathUtils.lerp(c.guard || 0, frozen ? 1 : 0, 1 - Math.exp(-dt * (frozen ? 23 : 9)));
  c.windup = THREE.MathUtils.lerp(c.windup || 0, windup, blend);
  c.scan = THREE.MathUtils.lerp(c.scan || 0, scanning ? 1 : 0, blend);
  const guard = c.guard;
  const rearUp = c.windup * (1 - guard);
  const rush = Math.min(1, pace / 4) * (1 - guard);
  const breathe = Math.sin(t * 2.3);
  const cycle = c.gait * Math.PI * 2;
  c.body.position.set(0.025 * s * Math.sin(cycle) * c.stride,
    s * (breathe * 0.009 + Math.cos(cycle * 2) * 0.024 * c.stride - 0.06 * rush + 0.13 * rearUp),
    s * (-0.10 * guard - 0.05 * rearUp));
  c.body.rotation.set(0.13 * rush - 0.27 * guard - 0.22 * rearUp,
    0.03 * Math.sin(cycle) * c.stride, 0.06 * Math.sin(cycle) * c.stride + Math.sin(t * 22) * 0.017 * guard);
  c.body.scale.set(1 - breathe * 0.008, 1 + breathe * 0.013, 1);
  c.body.updateMatrix();
  creatureBodyInverse.copy(c.body.matrix).invert();

  // Diagonal limbs share a step. The wrist travels back at body speed during the plant,
  // then takes a separate lifted arc to the next contact point.
  const plant = 0.62;
  c.limbs.forEach((limb, i) => {
    const phase = (c.gait + creatureStepOffsets[i]) % 1;
    const liftPhase = Math.max(0, (phase - plant) / (1 - plant));
    const travel = phase < plant ? 0.5 - phase / plant : -0.5 + liftPhase * liftPhase * (3 - 2 * liftPhase);
    const arc = Math.sin(liftPhase * Math.PI) * c.stride;
    const raised = limb.front ? Math.max(guard, rearUp * 0.78) : 0;
    const wristX = limb.side * s * THREE.MathUtils.lerp(0.78 + arc * 0.05, 0.46, raised);
    const wristY = s * THREE.MathUtils.lerp(0.075 + arc * (0.19 + 0.08 * rush), 0.79 + Math.sin(t * 18 + i) * 0.03 * guard, raised);
    const reachZ = (limb.front ? 0.55 : -0.55) * s + travel * strideDistance * plant * c.stride;
    const wristZ = THREE.MathUtils.lerp(reachZ, 0.78 * s, raised);
    poseCreatureLimb(limb, wristX, wristY, wristZ, THREE.MathUtils.lerp(-1.2 + arc * 0.24, -0.2, raised));
  });

  c.heads.forEach((h, i) => {
    const look = Math.sin(t * (1.75 + i * 0.32) + i * 2.1) * (0.09 + 0.48 * c.scan);
    h.g.rotation.set(0.32 + near * 0.17 - guard * 0.42 - rearUp * 0.25,
      look * (1 - guard) + Math.sin(t * 24 + i) * 0.055 * guard,
      h.tilt + Math.sin(t * 1.3 + i * 2) * 0.08 - Math.sin(cycle) * c.stride * 0.08);
    const open = 0.31 + near * 0.22 + rush * 0.2 + rearUp * 0.55 + guard * 0.23 +
      Math.max(0, Math.sin(t * (4 + i))) * 0.10;
    h.jaw.rotation.x = open;
    h.mouth.scale.y = h.mouthHeight * (0.8 + open * 0.8);
  });
}

Object.assign(entityParts, (function () {
  const c = makeCreature(1.15);
  entityGroup.add(c);
  entityGroup.visible = false;
  scene.add(entityGroup);
  return c.userData;
})());

let entityAnimT = 0;
let entityTension = 0; // 0-1, drives the building music

function animateEntity(dt, speed, near, frozen, windup, scanning) {
  entityAnimT += dt;
  animateCreature(entityParts, entityAnimT, speed, near, !!frozen, windup, scanning);
}

function turnHunterModel(dt, facing) {
  if (!entityGroup.visible) {
    entityGroup.rotation.y = facing;
    return;
  }
  const delta = facing - entityGroup.rotation.y;
  entityGroup.rotation.y += Math.atan2(Math.sin(delta), Math.cos(delta)) * (1 - Math.exp(-dt * 13));
}

function setFear(v) {
  document.getElementById("fear-vignette").style.opacity = v.toFixed(2);
}

function hasLineOfSight(ax, az, bx, bz) {
  const dx = bx - ax;
  const dz = bz - az;
  const steps = Math.ceil(Math.hypot(dx, dz) / 0.25);
  for (let i = 1; i < steps; i++) {
    if (isWall(ax + (dx * i) / steps, az + (dz * i) / steps)) return false;
  }
  return true;
}

function entityInBeam(e) {
  if (!hasFlashlightOn()) return false;
  const p = yawObject.position;
  const d = Math.hypot(e.x - p.x, e.z - p.z);
  if (d > ENTITY_BEAM_RANGE) return false;
  // Horizontal angle only (the creature is tall), as long as the player isn't
  // staring at the floor or ceiling.
  const yaw = yawObject.rotation.y;
  if (Math.abs(camera.rotation.x) > 0.7) return false;
  const tx = e.x - p.x;
  const tz = e.z - p.z;
  const len = Math.hypot(tx, tz) || 1;
  const dot = (-Math.sin(yaw) * tx + -Math.cos(yaw) * tz) / len;
  return dot > ENTITY_BEAM_COS && hasLineOfSight(p.x, p.z, e.x, e.z);
}

// ---- it walks, it doesn't phase: breadth-first search over the ground-floor grid ----
function cellFree(c, r) {
  if (r < 1 || r > 12 || c < 1 || c >= MAP[0].length - 1) return false;
  if (isWall(c + 0.5, r + 0.5)) return false;
  if (entityBlock.some((s) => s.maxX > c && s.minX < c + 1 && s.maxZ > r && s.minZ < r + 1)) return false;
  return !solids.some((s) => s.maxX > c && s.minX < c + 1 && s.maxZ > r && s.minZ < r + 1); // no furniture in the cell
}

// Returns the list of cells from (sx,sz) to (gx,gz), or null if it can't get there (closed doors, etc.).
function entityPath(sx, sz, gx, gz, freeCell = cellFree) {
  const sc = Math.floor(sx);
  const sr = Math.floor(sz);
  const gc = Math.floor(gx);
  const gr = Math.floor(gz);
  const key = (c, r) => r * 256 + c;
  const prev = new Map([[key(sc, sr), null]]);
  const queue = [[sc, sr]];
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  while (queue.length) {
    const [c, r] = queue.shift();
    if (c === gc && r === gr) {
      const path = [];
      let k = key(c, r);
      let cur = [c, r];
      while (cur) {
        path.push(cur);
        cur = prev.get(key(cur[0], cur[1]));
      }
      return path.reverse();
    }
    for (const [dc, dr] of dirs) {
      const nc = c + dc;
      const nr = r + dr;
      const k2 = key(nc, nr);
      if (prev.has(k2)) continue;
      if (dc && dr && (!freeCell(c + dc, r) || !freeCell(c, r + dr))) continue; // no squeezing through wall corners
      const isGoal = nc === gc && nr === gr;
      if (!isGoal && !freeCell(nc, nr)) continue;
      prev.set(k2, [c, r]);
      queue.push([nc, nr]);
    }
  }
  return null;
}

function spawnEntity() {
  const p = yawObject.position;
  let best = null;
  const lvl = levelOf(p.x);
  const options = ENTITY_SPAWNS_BY_LEVEL[lvl].filter(([x, z]) => cellFree(Math.floor(x), Math.floor(z)));
  options.sort(() => Math.random() - 0.5);
  for (const [x, z] of options) {
    const path = entityPath(x, z, p.x, p.z);
    if (!path) continue;
    if (path.length >= 8) {
      best = [x, z];
      break;
    }
    if (!best) best = [x, z];
  }
  if (!best) return false; // nowhere it can reach you from yet
  state.entity.x = best[0];
  state.entity.z = best[1];
  state.entity.mode = "active";
  state.entity.level = lvl;
  state.entity.dark = 0;
  state.entity.repath = 0;
  state.entity.path = null;
  resetHunterPerception(state.entity);
  if (!state.flags.entitySeen) state.flags.entitySeen = true;
  return true;
}


// ---- the breaker: a fuse panel you have to set right before the thing in the dark reaches you ----
const BREAKER_TIME = 24; // seconds until it arrives
const BREAKER_SIZE = 5;
let breakerEl = null;
function buildBreakerUI() {
  if (breakerEl) return;
  const wrap = document.createElement("div");
  wrap.id = "breaker-overlay";
  wrap.style.cssText = "position:fixed;inset:0;z-index:80;background:rgba(0,0,0,0.88);display:none;align-items:center;justify-content:center;user-select:none;";
  const panel = document.createElement("div");
  panel.style.cssText = "width:min(560px,92vw);padding:26px 26px 22px;background:linear-gradient(160deg,#4a4c47,#30322f);border:3px solid #1b1c1a;border-radius:6px;box-shadow:0 10px 40px #000,inset 0 0 40px #0008;";
  const lamps = document.createElement("div");
  lamps.style.cssText = "display:flex;justify-content:space-around;margin-bottom:22px;";
  const switches = document.createElement("div");
  switches.style.cssText = "display:flex;justify-content:space-around;";
  wrap._lamps = [];
  wrap._levers = [];
  for (let i = 0; i < BREAKER_SIZE; i++) {
    const lamp = document.createElement("div");
    lamp.style.cssText = "width:34px;height:34px;border-radius:50%;border:3px solid #151513;transition:background 0.12s,box-shadow 0.12s;";
    lamps.appendChild(lamp);
    wrap._lamps.push(lamp);
    const slot = document.createElement("div");
    slot.style.cssText = "width:56px;height:130px;background:#1b1c1a;border:3px solid #0e0e0d;border-radius:5px;position:relative;cursor:pointer;box-shadow:inset 0 0 12px #000;";
    const lever = document.createElement("div");
    lever.style.cssText = "position:absolute;left:8px;width:34px;height:56px;background:linear-gradient(90deg,#b9b6a8,#8f8c80);border-radius:4px;border:2px solid #25241f;transition:top 0.1s;box-shadow:0 3px 6px #000a;";
    slot.appendChild(lever);
    slot.addEventListener("mousedown", (e) => { e.preventDefault(); pressBreaker(i); });
    switches.appendChild(slot);
    wrap._levers.push(lever);
  }
  const barWrap = document.createElement("div");
  barWrap.style.cssText = "margin-top:22px;height:8px;background:#151513;border-radius:4px;overflow:hidden;";
  const bar = document.createElement("div");
  bar.style.cssText = "height:100%;width:100%;background:#a3201a;";
  barWrap.appendChild(bar);
  wrap._bar = bar;
  panel.append(lamps, switches, barWrap);
  wrap.appendChild(panel);
  document.body.appendChild(wrap);
  breakerEl = wrap;
}
function renderBreaker() {
  const b = state.breaker;
  breakerEl._lamps.forEach((l, i) => {
    l.style.background = b.on[i] ? "#4fe06a" : "#4a1210";
    l.style.boxShadow = b.on[i] ? "0 0 16px #4fe06a" : "none";
  });
  breakerEl._levers.forEach((l, i) => (l.style.top = b.on[i] ? "8px" : "62px"));
}
function openBreaker() {
  buildBreakerUI();
  const p = yawObject.position;
  const e = state.entity;
  // it comes from the furthest place it can still walk to you from
  let best = null;
  let bestLen = -1;
  const blvl = levelOf(p.x);
  ENTITY_SPAWNS_BY_LEVEL[blvl].forEach(([x, z]) => {
    if (!cellFree(Math.floor(x), Math.floor(z))) return;
    const path = entityPath(x, z, p.x, p.z);
    if (path && path.length > bestLen) {
      bestLen = path.length;
      best = [x, z];
    }
  });
  if (best) {
    e.x = best[0];
    e.z = best[1];
    e.mode = "active";
    e.level = blvl;
    e.dark = 0;
    e.path = null;
    e.repath = 0;
    state.flags.entitySeen = true;
    state.flags.hunts = (state.flags.hunts || 0) + 1; // the first two hunts are easier to win
  } else {
    e.mode = "gone"; // nothing can reach you right now; only the clock is left
    e.timer = 99;
  }
  // every lamp lit is the goal. Each switch also throws its neighbours, so it takes some working out.
  const on = new Array(BREAKER_SIZE).fill(true);
  const idx = [0, 1, 2, 3, 4].sort(() => Math.random() - 0.5).slice(0, 3);
  idx.forEach((i) => [i - 1, i, i + 1].forEach((j) => { if (j >= 0 && j < BREAKER_SIZE) on[j] = !on[j]; }));
  if (on.every(Boolean)) on[2] = false;
  state.breaker = { t: 0, on, L0: Math.max(6, bestLen - 1), done: false };
  state.phase = "breaker";
  keys.clear();
  if (document.pointerLockElement === renderer.domElement) document.exitPointerLock();
  breakerEl.style.display = "flex";
  breakerEl._bar.style.width = "100%";
  renderBreaker();
  playClick();
}
function closeBreaker() {
  if (breakerEl) breakerEl.style.display = "none";
  state.breaker = null;
}
function pressBreaker(i) {
  const b = state.breaker;
  if (!b || b.done || state.phase !== "breaker") return;
  [i - 1, i, i + 1].forEach((j) => { if (j >= 0 && j < BREAKER_SIZE) b.on[j] = !b.on[j]; });
  playClick();
  renderBreaker();
  if (b.on.every(Boolean)) {
    b.done = true;
    afterGameplay(playKnock, 120);
    afterGameplay(() => {
      if (state.phase !== "breaker") return;
      closeBreaker();
      state.phase = "explore";
      restorePower();
      renderer.domElement.requestPointerLock();
    }, 450);
  }
}
function updateBreaker(dt) {
  const b = state.breaker;
  if (state.phase !== "breaker" || !b || b.done) return;
  b.t += dt;
  breakerEl._bar.style.width = Math.max(0, 100 - (b.t / BREAKER_TIME) * 100) + "%";
  if (b.t >= BREAKER_TIME) {
    closeBreaker();
    caughtByEntity();
  }
}
// one switch: the whole building powers up, then the cellar's own supply dies five seconds later
function flipPowerSwitch() {
  if (state.flags.powerOn) return;
  restorePower();
  const lamp = new THREE.PointLight(0xffe9c0, 1.6, 14, 2);
  lamp.position.set(52.0, 2.4, 5.5);
  worldGroup.add(lamp);
  const t0 = gameplayMs;
  const tick = () => {
    if (!lamp.parent) return;
    const t = (gameplayMs - t0) / 1000;
    if (t < 4.0) lamp.intensity = 1.6;
    else if (t < 5.0) lamp.intensity = Math.random() < 0.5 ? 1.6 : 0.15 + Math.random() * 0.3; // it stutters
    else {
      worldGroup.remove(lamp);
      playClick();
      afterGameplay(playKnock, 150);
      return;
    }
    afterGameplay(tick, 60);
  };
  tick();
}
function restorePower() {
  state.flags.powerOn = true;
  if (state.entity.mode === "active") {
    state.entity.mode = "vanishing"; // the light burns it off
    state.entity.timer = 0.9;
    playVanish();
  } else {
    state.entity.mode = "gone"; // gone from here; it will turn up upstairs or below
    state.entity.timer = 14;
  }
  playClick();
  afterGameplay(playKnock, 200);
  buildWorld();
}

const DEATH_TIPS = [
  "Closed doors buy time. Hiding cover breaks the chase.",
  "It is faster in the dark. Keep your light on.",
  "The beam makes it back away.",
  "Hide in cover, watch it pass, and wait for the clear cue.",
  "Throw a tin can away from you and it goes to look.",
  "It hears you run. Walking is quieter.",
];
let tipIdx = 0;
function caughtByEntity(cause, source) {
  if (state.hiding || state.hideExitGrace > 0) return;
  clearRunSave();
  let tip = DEATH_TIPS[tipIdx++ % DEATH_TIPS.length];
  if (cause === "hide") tip = "Wait for the creature to move away before leaving cover.";
  else if (cause === "husk") tip = "When it draws its arms back, use the light or step aside. An axe hit buys time to escape.";
  else if (sprintK > 0.5 || loudT > 0.3) tip = "It heard you. Walking is quieter than running.";
  let te = document.getElementById("caught-tip");
  if (!te) { te = document.createElement("p"); te.id = "caught-tip"; te.style.cssText = "margin:6px 0 18px;opacity:.75;font-size:14px;max-width:340px"; document.getElementById("caught-retry-button").before(te); }
  te.textContent = tip;
  if (breakerEl) breakerEl.style.display = "none";
  state.breaker = null;
  state.phase = "caught";
  markScare();
  state.entity.mode = "done";
  keys.clear();
  playSting();
  voiceCool = 0;
  playVoice("whimper", 0.9, 1);
  setFear(1);
  entityTension = 0;
  if (document.pointerLockElement === renderer.domElement) document.exitPointerLock();
  startCaughtAnim(source); // it lunges, you go down, then the screen
}
// the catch: you whip round to face it, it lunges, and you collapse; the death screen follows
function startCaughtAnim(source) {
  const e = source || state.entity;
  const a = { t: 0, yaw0: yawObject.rotation.y, pit0: camera.rotation.x, y0: camera.position.y, ex: e.x, ez: e.z, has: !!(source ? source.mesh.visible : entityGroup.visible), source: source || null, shown: false };
  caughtAnim = a;
  setTimeout(() => showCaughtOverlay(a), 1800); // in case the loop is not running
}
function showCaughtOverlay(a) {
  if (caughtAnim !== a || a.shown) return;
  a.shown = true;
  document.getElementById("caught-overlay").classList.remove("hidden");
}
function updateCaughtAnim(dt) {
  const a = caughtAnim;
  if (!a || a.shown) return;
  a.t += dt;
  const c = (x) => Math.max(0, Math.min(1, x)), ease = (x) => x * x * (3 - 2 * x), p = yawObject.position;
  if (a.has) {
    const k = ease(c(a.t / 0.3));
    let dyaw = Math.atan2(p.x - a.ex, p.z - a.ez) - a.yaw0;
    while (dyaw > Math.PI) dyaw -= 2 * Math.PI; while (dyaw < -Math.PI) dyaw += 2 * Math.PI;
    yawObject.rotation.y = a.yaw0 + dyaw * k;
    camera.rotation.x = a.pit0 + (0.3 - a.pit0) * k; // you look up at it
    const l = ease(c(a.t / 0.35)), d0 = Math.hypot(p.x - a.ex, p.z - a.ez) || 1, d = Math.max(0.45, d0 * (1 - l) + 0.45 * l);
    const ux = (a.ex - p.x) / d0, uz = (a.ez - p.z) / d0;
    const group = a.source ? a.source.mesh : entityGroup;
    group.position.set(p.x + ux * d, 0, p.z + uz * d); // it closes the last metres in a lunge
    group.rotation.y = Math.atan2(-ux, -uz);
    group.visible = true;
    try {
      if (a.source) animateCreature(group.userData, a.source.t + a.t, 5, 1, false);
      else animateEntity(dt, 5, 1, false);
    } catch (e) {}
  }
  const f = ease(c((a.t - 0.35) / 0.55)); // your legs go
  camera.position.y = a.y0 - 1.0 * f;
  camera.rotation.z = 0.8 * f * (a.yaw0 >= 0 ? 1 : -1);
  if (a.t > 1.2) showCaughtOverlay(a);
}

// Move with wall collision (per axis, like the player), so it can never end up inside a wall.
function entityStep(e, mx, mz) {
  const r = 0.22;
  const ox = e.x, oz = e.z;
  if (!isWall(e.x + mx + Math.sign(mx || 1) * r, e.z)) e.x += mx;
  if (!isWall(e.x, e.z + mz + Math.sign(mz || 1) * r)) e.z += mz;
  if (isWall(e.x, e.z)) { e.x = ox; e.z = oz; } // never end up inside a wall
}

// The hunter pursues evidence, never an unseen player's live coordinates.
const HUNTER_MEMORY_SECONDS = 12;
const HUNTER_SEARCH_SECONDS = 5;
const HUNTER_SIGHT_COS = Math.cos(Math.PI * 0.4); // 144-degree forward field
function resetHunterPerception(e) {
  e.hidePass = null;
  e.awareness = { state: "patrol", goal: null, memory: 0, searchLeft: 0,
    anchor: null, waypoint: 0, wait: 0, time: 0, knownLocker: null,
    ignoreLocker: null, heardCan: null, heardNoise: null, seesPlayer: false };
  e.facing = 0;
  e.chase = 0; e.running = false; e.react = 0; e.stare = 0; e.wasBeam = false;
  e.noticed = 0; e.search = 0; e.stuck = 0; e.path = null; e.repath = 0;
  e.sx = e.x; e.sz = e.z;
  return e.awareness;
}
function hunterCanSee(e, x, z) {
  if (levelOf(e.x) !== levelOf(x)) return false;
  const dx = x - e.x, dz = z - e.z, distance = Math.hypot(dx, dz);
  const sightRange = levelOf(x) === 1 && state.crouch && !(e.chase > 0) ? 4.25 : ENTITY_SIGHT;
  if (distance >= sightRange || !hasLineOfSight(e.x, e.z, x, z)) return false;
  if (distance < 1.5) return true; // close awareness still needs clear sight
  const facing = Number.isFinite(e.facing) ? e.facing : 0;
  return (Math.sin(facing) * dx + Math.cos(facing) * dz) / distance > HUNTER_SIGHT_COS;
}
function hunterHears(e, x, z, range) {
  if (levelOf(e.x) !== levelOf(x)) return false;
  const reach = hasLineOfSight(e.x, e.z, x, z) ? range : range * 0.6;
  return Math.hypot(x - e.x, z - e.z) < reach;
}
const intercomLamps = new Map();
let tenantFigure = null;

function buildTenantRescue() {
  for (const stair of TENANT_STAIRS) {
    if (levelOf(stair.x) !== levelOf(yawObject.position.x)) continue;
    addBox(0.08, 2.2, 0.95, stair.x, 1.1, stair.y, 0x425547);
    addBox(0.09, 0.055, 0.56, stair.x - 0.06, 1.02, stair.y, 0xadaba0);
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(0.68, 0.19),
      basementSign("tenantStair", "SERVICE STAIRS", "FLOORS 1 / 2", "#a4bb9a"));
    sign.rotation.y = -Math.PI / 2;
    sign.position.set(stair.x - 0.05, 1.69, stair.y);
    worldGroup.add(sign);
  }
  tenantFigure = new THREE.Group();
  const part = (w,h,d,x,y,z,color) => {
    const m = addBox(w,h,d,x,y,z,color);
    tenantFigure.add(m);
    return m;
  };
  part(0.36,0.56,0.22,0,0.98,0,0x596e71);
  part(0.2,0.24,0.18,0,1.39,0,0xb89078);
  part(0.23,0.11,0.21,0,1.5,-0.018,0x63554e);
  part(0.24,0.15,0.07,0,1.38,-0.09,0x63554e);
  tenantFigure.userData.legs = [];
  for (const side of [-1,1]) {
    part(0.10,0.46,0.13,side*0.216,0.96,0.03,0x596e71);
    const hip = new THREE.Group();
    hip.position.set(side*0.095,0.73,0);
    hip.add(part(0.145,0.66,0.16,0,-0.34,0,0x353637));
    tenantFigure.add(hip);
    tenantFigure.userData.legs.push(hip);
  }
  worldGroup.add(tenantFigure);
  updateTenant(0);
}

function signalTenant() {
  if (state.flags.tenantRun || state.flags.tenantSafe) return;
  const call = state.flags.lineCall;
  if (call?.receiver !== "line11" || call.phase !== "inspect" || !call.secondTurn) {
    say(call?.receiver === "line11" ? "She shakes her head. Wait for the second turn." : "She points to the intercom. Ring 11 first.", 2300);
    return;
  }
  state.flags.tenantRun = { x: TENANT_ROUTE[0][0], z: TENANT_ROUTE[0][1], next: 1, stride: 0 };
  state.doorsOpen.f2s4 = true;
  say("She nods and slips into the hall.", 1800);
  saveRun();
}

function updateTenant(dt) {
  if (!tenantFigure) return;
  const f = state.flags, run = f.tenantRun;
  tenantFigure.visible = !f.tenantSafe;
  if (f.tenantSafe) return;
  if (!run) {
    tenantFigure.position.set(TENANT_ROUTE[0][0], 0, TENANT_ROUTE[0][1]);
    tenantFigure.rotation.y = Math.PI;
    return;
  }
  const [x,z] = TENANT_ROUTE[run.next];
  const dx=x-run.x, dz=z-run.z, distance=Math.hypot(dx,dz);
  const step = Math.min(distance,dt*2.35);
  if (distance > 0) {
    run.x += dx/distance*step; run.z += dz/distance*step;
    tenantFigure.rotation.y = Math.atan2(dx,dz);
  }
  run.stride += step*6.2;
  tenantFigure.position.set(run.x, Math.abs(Math.sin(run.stride))*0.028, run.z);
  tenantFigure.userData.legs.forEach((leg,i) => leg.rotation.x = Math.sin(run.stride+i*Math.PI)*0.48);
  if (dt > 0 && distance <= step && ++run.next === TENANT_ROUTE.length) {
    f.tenantSafe = true;
    delete f.tenantRun;
    tenantFigure.visible = false;
    say("A key turns. The east service stairs are open to the ground floor.", 3500);
    addLog("The tenant of 17 unlocked the east service stairs on both floors.");
    saveRun();
  }
}

function buildIntercom(line) {
  const inward = line.y < 5 ? -1 : 1;
  addBox(0.32, 0.46, 0.09, line.x, 1.43, line.y, 0x675f4f);
  const face = line.y + inward * 0.065;
  for (let i = 0; i < 4; i++) addBox(0.2, 0.014, 0.014, line.x, 1.57 - i * 0.029, face, 0x272521);
  for (let i = 0; i < 2; i++) addBox(0.06, 0.055, 0.025, line.x - 0.055 + i * 0.11, 1.31, face, 0xa79c78);
  const lamp = addBox(0.05, 0.037, 0.024, line.x - 0.08, 1.39, face, 0xaeb48a);
  lamp.material.emissive.setHex(0x353c20);
  intercomLamps.set(line.id, lamp.material);
  const door = DOORS.find(item => item.id === line.room);
  const spill = new THREE.Mesh(new THREE.PlaneGeometry(1.22, 1.42), new THREE.ShaderMaterial({
    transparent: true, depthWrite: false,
    uniforms: {
      north: { value: inward < 0 ? 1 : 0 }, boots: { value: new THREE.Vector2(-0.14, 0.14) },
      obstruction: { value: 0 }, brightness: { value: 1 },
    },
    vertexShader: `
      varying vec2 floorUV;
      void main() {
        floorUV = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      varying vec2 floorUV;
      uniform vec2 boots;
      uniform float north, obstruction, brightness;
      void main() {
        float depth = mix(1.0 - floorUV.y, floorUV.y, north);
        float across = (floorUV.x - 0.5) * 1.22;
        float spread = 1.0 + 0.32 * depth;
        float edge = 1.0 - smoothstep(0.39, 0.44 + 0.06 * depth, abs(across) / spread);
        float distanceToBoot = min(abs(across - boots.x * spread), abs(across - boots.y * spread));
        float penumbra = 1.0 - smoothstep(0.04, 0.087 + 0.11 * depth, distanceToBoot);
        float spill = edge * pow(1.0 - depth, 2.3) * (1.0 - obstruction * penumbra);
        gl_FragColor = vec4(vec3(0.65, 0.45, 0.23), brightness * spill * (0.4 + 0.38 * exp(-depth * 18.0)));
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  }));
  spill.rotation.x = -Math.PI / 2;
  spill.position.set(door.x, 0.023, door.y + inward * 0.73);
  spill.userData.disposeMaterial = true;
  spill.userData.noShadow = true;
  worldGroup.add(spill);
  doorPivots[door.id].userData.threshold = { spill, x: null, z: null, stride: 0 };
}

function animateThresholds(dt) {
  if (levelOf(yawObject.position.x) !== 1) return;
  const john = state.entity, call = state.flags.lineCall;
  for (const line of INTERCOMS) {
    const pivot = doorPivots[line.room], view = pivot?.userData.threshold;
    if (!view) continue;
    const u = view.spill.material.uniforms;
    u.brightness.value = THREE.MathUtils.clamp(1 - Math.abs(pivot.rotation.y) / 1.42, 0, 1);
    const inHall = john.mode === "active" && john.level === 1 && john.z >= 5 && john.z < 8;
    if (inHall) {
      if (view.x !== null) view.stride += Math.min(0.4, Math.hypot(john.x-view.x, john.z-view.z)) * 7.8;
      view.x = john.x;
      view.z = john.z;
      const pressing = call?.receiver === line.id && call.phase === "inspect";
      const sway = pressing ? 0.028 * Math.sin(Math.PI * Math.min(1,call.hold / 3.13)) : 0.045 * Math.sin(view.stride);
      const center = (john.x - view.spill.position.x) * 0.87;
      u.boots.value.set(center - 0.145 + sway, center + 0.145 - sway * 0.6);
    } else view.x = null;
    const distance = inHall ? Math.abs(john.z - pivot.position.z) : 3;
    const shade = 1 - THREE.MathUtils.smoothstep(distance, 1.1, 2.8);
    u.obstruction.value = THREE.MathUtils.lerp(u.obstruction.value, shade, 1 - Math.exp(-12 * dt));
  }
}

function atIntercom(line) {
  const p = yawObject.position;
  return (line.y < 5 ? p.z < 4 : p.z > 9) && Math.hypot(p.x - line.x, p.z - line.y) < 1.4 &&
    hasLineOfSight(p.x, p.z, line.x, line.y);
}

function intercomBuzz(line) {
  if (!audioReady()) return;
  const t = audioCtx.currentTime, tone = audioCtx.createOscillator(), envelope = audioCtx.createGain();
  tone.type = "square";
  tone.frequency.value = 465;
  envelope.gain.setValueAtTime(0.001, t);
  envelope.gain.linearRampToValueAtTime(0.18, t + 0.02);
  envelope.gain.exponentialRampToValueAtTime(0.001, t + 0.23);
  tone.connect(envelope).connect(spatialNode(line.x, line.y, 2.3));
  tone.start(t);
  tone.stop(t + 0.25);
}

function updateIntercom(dt) {
  const call = state.flags.lineCall;
  if (!call) return;
  const line = INTERCOMS.find(item => item.id === call.receiver);
  if (!line) { delete state.flags.lineCall; return; }
  const door = DOORS.find(item => item.id === line.room);
  const handles = doorPivots[line.room]?.children[0]?.userData.callHandles || [];
  const previous = call.age;
  call.age += dt;
  const nearby = levelOf(yawObject.position.x) === 1 && !state.flags.finale;
  let flashing = false, angle = 0;
  if (nearby) {
    for (const start of [0.4, 2.2, 4.0]) {
      for (let i = 0; i < line.marks; i++) {
        const beat = start + i * 0.42;
        if (previous < beat && call.age >= beat) intercomBuzz(line);
        if (call.age >= beat && call.age < beat + 0.25) flashing = true;
      }
    }
    if (call.phase === "inspect") {
      const lastHold = call.hold;
      call.hold += dt;
      if (isDoorOpen(door) && ((call.hold >= 0.35 && lastHold < 1.03) ||
          (call.hold >= 2.45 && lastHold < 3.13))) call.missedHandle = true;
      if (lastHold < 3.13 && call.hold >= 3.13 && !call.missedHandle && state.entity.mode === "active" &&
          !state.hiding && Math.hypot(state.entity.x-door.x,state.entity.z-door.y)<2.1) {
        call.secondTurn = true;
        if (line.number === 11 && state.flags.tenantWaiting && !state.flags.tenantSafe)
          say("The handle springs back a second time. Signal her now.", 2300);
      }
      for (const start of [0.35, 2.45]) {
        const progress = (call.hold - start) / 0.68;
        if (progress >= 0 && progress < 1 && !isDoorOpen(door)) {
          const second = start > 2;
          const press = THREE.MathUtils.smoothstep(progress, 0, second ? 0.32 : 0.50);
          const release = THREE.MathUtils.smoothstep(progress, second ? 0.69 : 0.57, 0.90);
          const rebound = Math.sin(Math.PI * THREE.MathUtils.smoothstep(progress, 0.87, 1));
          angle = (second ? 0.72 : 0.48) * press * (1 - release) - 0.043 * rebound;
        }
        if (lastHold < start && call.hold >= start) {
          if (!isDoorOpen(door)) playCanHit(door.x, door.y, 0.23);
          else playHumanStep(door.x, door.y, 0.8);
        }
      }
      if (call.hold >= (state.flags.tenantWaiting && !state.flags.tenantSafe && line.number === 11 ? 8 : 5.1)) call.phase = "spent";
    }
  }
  for (const handle of handles) handle.rotation.z = angle;
  intercomLamps.get(line.id)?.emissive.setHex(flashing ? 0xedcc69 : 0x353c20);
  if (!nearby || (call.age >= 23 && call.phase !== "inspect")) {
    delete state.flags.lineCall;
  }
}

function followIntercom(e, a, inBeam) {
  const call = state.flags.lineCall;
  if (!call || e.level !== 1 || call.age < 0.4 || call.phase === "spent") return false;
  const line = INTERCOMS.find(item => item.id === call.receiver);
  const door = DOORS.find(item => item.id === line.room);
  const standOff = isDoorOpen(door) ? 1.5 : 0.85;
  const x = door.x, z = door.y + (line.y < 5 ? standOff : -standOff);
  const p = yawObject.position;
  if (inBeam || (Math.hypot(e.x - p.x, e.z - p.z) < 1.25 && hunterCanSee(e, p.x, p.z))) {
    if (call.phase !== "ring") call.phase = "spent";
    return false;
  }
  if (call.phase === "ring") {
    if (call.age > 5 || !hunterHears(e, line.x, line.y, 32) || !entityPath(e.x, e.z, x, z)) return false;
    call.phase = "approach";
  }
  e.chase = 0;
  if (call.phase === "approach" && Math.hypot(e.x - x, e.z - z) > 0.36) {
    rememberHunterGoal(e, x, z, "intercom");
    return true;
  }
  if (call.phase === "approach") {
    forgetHunterGoal(e);
    call.phase = "inspect";
    if (isDoorOpen(door) && !doorCloseBlockReason(door)) {
      state.doorsOpen[door.id] = false;
      playDoorCreak({ ...door, closing: true });
    }
    say(isDoorOpen(door) ? "Boots stop at the open door of " + line.number + "."
      : "Boots stop outside " + line.number + ". The latch shifts.", 1900);
  }
  e.facing = Math.atan2(door.x - e.x, door.y - e.z);
  return true;
}

function serviceBellStatus() {
  if (!state.flags.powerOn) return "Intake bell has no power";
  const bell = state.serviceBell;
  if (!bell) return "";
  return bell.elapsed < SERVICE_BELL.delay ? "Bell armed. Move before it rings." : "Intake bell resetting";
}
function armServiceBell() {
  const p = yawObject.position;
  if (state.hiding || serviceBellStatus() || Math.hypot(p.x - SERVICE_BELL.x, p.z - SERVICE_BELL.y) >= 1.4
    || !hasLineOfSight(p.x, p.z, SERVICE_BELL.x, SERVICE_BELL.y)) return;
  state.serviceBell = { elapsed: 0 };
  playClick();
}
function updateServiceBell(dt) {
  const bell = state.serviceBell, p = yawObject.position;
  if (!bell || state.phase !== "explore" || state.transition || levelOf(p.x) !== 2 || p.z >= 13) return;
  const previous = bell.elapsed;
  bell.elapsed += dt;
  for (const time of [SERVICE_BELL.delay, SERVICE_BELL.delay + 0.7, SERVICE_BELL.delay + 1.4]) {
    if (previous < time && bell.elapsed >= time) playCanHit(SERVICE_BELL.soundX, SERVICE_BELL.soundZ, 0.8);
  }
  if (bell.elapsed >= SERVICE_BELL.recovery) state.serviceBell = null;
}
function activeServiceBell() {
  const bell = state.serviceBell;
  return bell && bell.elapsed >= SERVICE_BELL.delay && bell.elapsed < SERVICE_BELL.delay + 5 ? bell : null;
}
function inUpstairsTvRoom(x, z) {
  return x >= 28 && x < 32 && z >= 9 && z < 12;
}
function upstairsTvStatus() {
  const tv = state.upstairsTv;
  if (!tv) return "";
  if (tv.elapsed < UPSTAIRS_TV.delay) return "TV set. Leave before it turns on.";
  return activeUpstairsTv() ? "TV playing static" : "TV resetting";
}
function armUpstairsTv(hotspot) {
  const p = yawObject.position;
  if (state.upstairsTv || !inUpstairsTvRoom(p.x, p.z) || Math.hypot(p.x - hotspot.x, p.z - hotspot.y) >= 1.4
    || !hasLineOfSight(p.x, p.z, hotspot.x, hotspot.y)) return;
  state.upstairsTv = { elapsed: 0 };
  playClick();
}
function activeUpstairsTv() {
  const tv = state.upstairsTv;
  return tv && tv.elapsed >= UPSTAIRS_TV.delay && tv.elapsed < UPSTAIRS_TV.delay + UPSTAIRS_TV.duration ? tv : null;
}
function updateUpstairsTv(dt) {
  const tv = state.upstairsTv;
  if (!tv || state.phase !== "explore" || state.transition || levelOf(yawObject.position.x) !== 1) return;
  const previous = tv.elapsed;
  tv.elapsed += dt;
  for (const time of [UPSTAIRS_TV.delay, UPSTAIRS_TV.delay + 1.9]) {
    if (previous < time && tv.elapsed >= time) playStatic(UPSTAIRS_TV.soundX, UPSTAIRS_TV.soundZ);
  }
  if (upstairsTvScreen) {
    const playing = activeUpstairsTv();
    upstairsTvScreen.emissive.setHex(playing ? 0x819d8b : 0x050805);
    upstairsTvScreen.emissiveIntensity = playing ? 0.65 + Math.sin(tv.elapsed * 34) * 0.25 : 1;
  }
  if (tv.elapsed >= UPSTAIRS_TV.recovery) state.upstairsTv = null;
}
function emitHunterNoise(x, z, range, kind) {
  state.hunterNoise = { x, z, range, kind, t: 1 };
}
function rememberHunterGoal(e, x, z, kind) {
  const a = e.awareness || resetHunterPerception(e), old = a.goal;
  if (!old || old.kind !== kind || Math.hypot(old.x - x, old.z - z) > 0.25) {
    e.path = null; e.repath = 0; e.stuck = 0;
  }
  a.goal = { x, z, kind }; // copy the observation, never retain the player object
  a.state = kind === "seen" ? "chase" : kind === "search" ? "search" : kind === "patrol" ? "patrol" : "investigate";
  a.memory = kind === "search" || kind === "patrol" ? 0 : HUNTER_MEMORY_SECONDS;
  if (kind !== "search") { a.anchor = null; a.searchLeft = 0; }
  if (kind !== "locker") a.knownLocker = null;
}
function forgetHunterGoal(e) {
  const a = e.awareness;
  a.goal = null; a.memory = 0; a.anchor = null; a.searchLeft = 0;
  a.knownLocker = null; a.state = "patrol"; a.wait = 0.6;
  e.chase = 0; e.running = false; e.path = null; e.repath = 0; e.stuck = 0;
}
function hunterWaypoint(e, searching) {
  const a = e.awareness;
  if (!searching) {
    const places = ENTITY_SPAWNS_BY_LEVEL[e.level] || [];
    for (let i = 0; i < places.length; i++) {
      const [x, z] = places[(a.waypoint++) % places.length];
      if (Math.hypot(x - e.x, z - e.z) > 1.5 && canStand(x, z) && entityPath(e.x, e.z, x, z)) return { x, z };
    }
  }
  const center = searching ? a.anchor : e;
  const offsets = [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [-1, -1], [1, -1]];
  for (let i = 0; i < offsets.length; i++) {
    const [dx, dz] = offsets[(a.waypoint++) % offsets.length];
    const x = Math.floor(center.x) + dx + 0.5, z = Math.floor(center.z) + dz + 0.5;
    if (levelOf(x) === e.level && Math.hypot(x - e.x, z - e.z) > 0.4 && cellFree(Math.floor(x), Math.floor(z)) && canStand(x, z) && entityPath(e.x, e.z, x, z)) return { x, z };
  }
  return null;
}
function updateHunterPerception(e, dt, inBeam, breaking) {
  const a = e.awareness || resetHunterPerception(e), p = yawObject.position, hiding = state.hiding;
  a.time += dt; a.wait = Math.max(0, a.wait - dt); a.memory = Math.max(0, a.memory - dt);
  e.chase = Math.max(0, (e.chase || 0) - dt);
  if (a.ignoreLocker) a.ignoreLocker.t = Math.max(0, a.ignoreLocker.t - dt);
  a.seesPlayer = false;
  if (breaking) { a.state = "scripted"; a.goal = { x: p.x, z: p.z, kind: "breaker" }; return a; }
  if (hiding) { a.knownLocker = null; a.goal = null; a.memory = 0; a.state = "patrol"; return a; }
  if (followIntercom(e, a, inBeam)) return a;
  if (a.goal?.kind === "intercom") forgetHunterGoal(e);
  if (!hiding && (inBeam || hunterCanSee(e, p.x, p.z))) {
    a.seesPlayer = true;
    rememberHunterGoal(e, p.x, p.z, "seen"); e.chase = 3;
    return a;
  }
  if (!hiding && !state.crouch && sprintK > 0.5 && Math.hypot(moveVX, moveVZ) > 0.4 && hunterHears(e, p.x, p.z, 10)) {
    rememberHunterGoal(e, p.x, p.z, "sprint"); e.chase = 0;
    return a;
  }
  const noise = state.hunterNoise;
  if (!a.knownLocker && noise && noise.t > 0 && a.heardNoise !== noise && hunterHears(e, noise.x, noise.z, noise.range)) {
    a.heardNoise = noise;
    if (noise.kind === "gasp") a.ignoreLocker = null;
    rememberHunterGoal(e, noise.x, noise.z, "noise"); e.chase = 0;
    return a;
  }
  const can = state.distract;
  // A fresh impact can override remembered pursuit once direct sight is broken.
  if (!a.knownLocker && can && can.t > 6.5 && a.heardCan !== can && hunterHears(e, can.x, can.z, 14)) {
    a.heardCan = can;
    rememberHunterGoal(e, can.x, can.z, "can"); e.chase = 0;
    return a;
  }
  const bell = state.serviceBell && activeServiceBell();
  if (bell && a.heardBell !== bell && hunterHears(e, SERVICE_BELL.soundX, SERVICE_BELL.soundZ, SERVICE_BELL.range)) {
    a.heardBell = bell;
    rememberHunterGoal(e, SERVICE_BELL.soundX, SERVICE_BELL.soundZ, "bell"); e.chase = 0;
    return a;
  }
  const tv = levelOf(e.x) === 1 && activeUpstairsTv();
  if (tv && a.heardTv !== tv && hunterHears(e, UPSTAIRS_TV.soundX, UPSTAIRS_TV.soundZ, UPSTAIRS_TV.range)
    && entityPath(e.x, e.z, UPSTAIRS_TV.approachX, UPSTAIRS_TV.approachZ)) {
    a.heardTv = tv;
    rememberHunterGoal(e, UPSTAIRS_TV.approachX, UPSTAIRS_TV.approachZ, "tv");
    e.chase = 0;
    return a;
  }
  if (a.goal && !["patrol", "search"].includes(a.goal.kind) && a.memory <= 0) forgetHunterGoal(e);
  if (a.state === "chase") a.state = "investigate";
  if (a.goal && !["patrol", "search"].includes(a.goal.kind)) {
    const distance = Math.hypot(a.goal.x - e.x, a.goal.z - e.z);
    const emptyLocker = a.goal.kind === "locker" && distance < 1 && hasLineOfSight(e.x, e.z, a.goal.x, a.goal.z) && (!hiding || Math.hypot(hiding.fx - a.goal.x, hiding.fz - a.goal.z) > 0.25);
    if ((a.goal.kind !== "locker" && distance < 0.6) || emptyLocker) {
      a.anchor = { x: a.goal.x, z: a.goal.z }; a.goal = null;
      a.knownLocker = null; a.state = "search"; a.searchLeft = HUNTER_SEARCH_SECONDS;
      e.chase = 0; e.path = null; e.repath = 0;
    }
  }
  if (a.state === "search") {
    a.searchLeft -= dt;
    if (a.searchLeft <= 0) forgetHunterGoal(e);
    else if (a.wait <= 0 && (!a.goal || Math.hypot(a.goal.x - e.x, a.goal.z - e.z) < 0.4)) {
      const next = hunterWaypoint(e, true);
      if (next) { rememberHunterGoal(e, next.x, next.z, "search"); a.wait = 0.35; }
      else { a.goal = null; a.wait = 0.6; }
    }
  }
  if (a.state === "patrol") {
    if (a.goal && Math.hypot(a.goal.x - e.x, a.goal.z - e.z) < 0.4) { a.goal = null; a.wait = 0.8; e.path = null; }
    if (!a.goal && a.wait <= 0) {
      const next = hunterWaypoint(e, false);
      if (next) rememberHunterGoal(e, next.x, next.z, "patrol");
      else a.wait = 1;
    }
  }
  return a;
}

function updateEntity(dt) {
  const e = state.entity;
  entityTension = 0;
  const breaking = state.phase === "breaker";
  entityGroup.visible = false; // the stalker's body is revealed only in the lower-level encounter
  if ((state.phase !== "explore" && !breaking) || state.flags.tut === "open") return;
  if (inStorageRoom(yawObject.position.x, yawObject.position.z) || state.flags.finale || state.transition) return;
  if (state.hunterNoise) state.hunterNoise.t = Math.max(0, state.hunterNoise.t - dt);
  if (state.distract) state.distract.t = Math.max(0, state.distract.t - dt);
  if (e.mode === "vanishing") {
    // the lights came on: it flickers, shrinks and is gone
    e.timer -= dt;
    setFear(Math.max(0, e.timer / 0.9) * 0.5);
    if (e.timer <= 0) {
      e.mode = "gone";
      e.timer = 12; // it will find you again
      entityGroup.visible = false;
      entityGroup.scale.set(1, 1, 1);
      setFear(0);
    }
    return;
  }
  // Before the power is on it haunts the ground floor. Once the lights are on it can only be
  // upstairs or in the basement.
  const lvl = levelOf(yawObject.position.x);
  const haunted = state.flags.powerOn ? lvl >= 1 : lvl === 0 || state.phase === "breaker";
  if (!haunted) {
    entityGroup.visible = false;
    setFear(0);
    if (e.mode === "active") {
      e.mode = "gone"; // you left its floor; it loses you
      e.timer = 8 + Math.random() * 6;
    }
    return;
  }
  if (e.mode === "active" && e.level !== lvl) {
    entityGroup.visible = false;
    setFear(0);
    e.mode = "gone";
    e.timer = 6 + Math.random() * 6;
    return;
  }
  if (e.mode === "idle" || e.mode === "done") {
    entityGroup.visible = false;
    return;
  }
  if (e.mode === "waiting" || e.mode === "gone") {
    entityGroup.visible = false;
    setFear(0);
    e.timer -= dt;
    if (e.timer <= 0 && !spawnEntity()) e.timer = 2; // try again shortly
    return;
  }

  // active
  const previousX = e.x, previousZ = e.z;
  if (!breaking && movePastHiding(e, dt, true)) {
    e.closeFor = 0;
    setFear(state.hiding ? 0.15 : 0); entityTension = state.hiding ? 0.15 : 0;
    return;
  }
  if (isOutside()) {
    if (e.awareness) forgetHunterGoal(e);
    entityGroup.visible = false;
    setFear(0);
    return;
  }
  const p = yawObject.position;
  const inBeam = !breaking && entityInBeam(e); // both hands are on the panel: no light, no beam
  const lit = (!breaking && hasFlashlightOn()) || groundLit();
  const awareness = updateHunterPerception(e, dt, inBeam, breaking);

  // the longer you stay in the dark, the faster it comes
  if (inBeam) e.dark = Math.max(0, (e.dark || 0) - dt * 3);
  else if (!lit) e.dark = (e.dark || 0) + dt;
  else e.dark = Math.max(0, (e.dark || 0) - dt);
  const k = Math.min(1, e.dark / ENTITY_DARK_RAMP);
  // stare at it too long and it can't bear the light: it flickers out
  if (inBeam) {
    e.stare = (e.stare || 0) + dt;
    if (!e.wasBeam) playFreeze();
  } else e.stare = Math.max(0, (e.stare || 0) - dt * 0.6);
  e.wasBeam = inBeam;
  if (e.stare >= ((state.flags.hunts || 0) <= 2 ? 6.5 : ENTITY_STARE_LIMIT)) {
    e.stare = 0;
    e.mode = "vanishing";
    e.timer = 0.9;
    return;
  }

  let speed;
  let dir = 1;
  if (inBeam) {
    speed = ENTITY_RECOIL_SPEED; // caught in the light: it can't bear it and slowly backs away into the dark
    dir = -1;
    state.flags.entityRecoiled = true;
  } else if (lit) {
    speed = ENTITY_SPEED_WATCHING + k * 0.5;
  } else {
    speed = ENTITY_SPEED_DARK + k * k * (ENTITY_SPEED_RUSH - ENTITY_SPEED_DARK);
  }
  // Charge only on sight or briefly toward the last place actually seen.
  if (!inBeam && !breaking) {
    if (e.chase > 0 && awareness.goal && awareness.goal.kind === "seen") {
      e.react = Math.max(0, (e.react || 0) - dt);
      speed = Math.max(speed, ENTITY_CHASE_SPEED * ((state.flags.hunts || 0) <= 2 ? 0.86 : 1) * (1 - e.react / 1.0)); // it spots you, rears up for a beat, THEN bolts
      if (!e.running) {
        e.running = true;
        e.react = 1.0;
        joltCamera(0.9);
        if (sinceScare() > 6) { playSting(); playVoice("gasp", 0.8, 2); markScare(); }
      }
    } else {
      e.running = false;
      const cap = awareness.state === "search" ? 1.0 : awareness.state === "patrol" ? 1.1 : 1.6;
      speed = awareness.goal ? Math.min(speed, cap) : 0;
      if (awareness.goal?.kind === "intercom") speed = 2.25;
    }
  } else e.running = false;

  const target = awareness.goal;
  if (breaking && state.breaker) {
    // it arrives exactly as the time runs out, getting faster the whole way
    const b = state.breaker;
    speed = (b.L0 / BREAKER_TIME) * (0.5 + Math.min(1, b.t / BREAKER_TIME));
  }
  const step = speed * dt;
  let faceX = inBeam ? p.x - e.x : target ? target.x - e.x : 0;
  let faceZ = inBeam ? p.z - e.z : target ? target.z - e.z : 0;
  if (dir < 0) {
    // recoil straight back, still blocked by walls
    const d0 = Math.hypot(faceX, faceZ) || 1;
    entityStep(e, (-faceX / d0) * step, (-faceZ / d0) * step);
  } else {
    // follow a path around walls, doors and furniture
    e.repath = (e.repath || 0) - dt;
    if (target && (e.repath <= 0 || !e.path)) {
      e.path = entityPath(e.x, e.z, target.x, target.z);
      e.repath = 0.2;
    }
    let tx = target ? target.x : e.x;
    let tz = target ? target.z : e.z;
    if (e.path && e.path.length > 1) {
      // aim for the centre of the next cell; when close to the last one, go straight for the player
      const next = e.path[1];
      tx = next[0] + 0.5;
      tz = next[1] + 0.5;
      if (target && e.path.length === 2 && Math.hypot(target.x - e.x, target.z - e.z) < 1.2 && hasLineOfSight(e.x, e.z, target.x, target.z)) {
        tx = target.x;
        tz = target.z;
      }
    } else if (target && !e.path) {
      tx = e.x; // no way through right now (a closed door): it waits, pounding on it, then loses interest
      tz = e.z;
      e.stuck = (e.stuck || 0) + dt;
      e.bang = (e.bang || 0) - dt;
      if (e.bang <= 0 && e.stuck < 7) { e.bang = 1.1 + Math.random() * 1.2; playBang(); }
      if (e.stuck > 7) {
        e.stuck = 0;
        e.mode = "gone";
        e.timer = 10 + Math.random() * 8;
        entityGroup.visible = false;
        setFear(0);
        return;
      }
    }
    if (e.path) e.stuck = 0;
    const mx = tx - e.x;
    const mz = tz - e.z;
    const md = Math.hypot(mx, mz);
    const inspecting = target && target.kind === "locker" && Math.hypot(target.x - e.x, target.z - e.z) < 0.9;
    if (target && md > 0.02 && !inspecting) {
      const s = Math.min(step, md);
      entityStep(e, (mx / md) * s, (mz / md) * s);
      faceX = mx;
      faceZ = mz;
    }
  }

  const nd = Math.hypot(p.x - e.x, p.z - e.z);
  if (inBeam && nd > ENTITY_BEAM_RANGE) {
    e.mode = "gone";
    e.timer = 8 + Math.random() * 7;
    entityGroup.visible = false;
    setFear(0);
    return;
  }
  const near = Math.max(0, Math.min(1, 1 - (nd - ENTITY_CATCH_DIST) / 6));
  if (inBeam || breaking || awareness.seesPlayer) e.facing = Math.atan2(p.x - e.x, p.z - e.z);
  else if (target && Math.hypot(faceX, faceZ) > 0.02) e.facing = Math.atan2(faceX, faceZ);
  else e.facing = (e.facing || 0) + dt * 0.65;
  { // The footsteps move with the stalker even while the player can't see him.
    const mv = Math.hypot(e.x - previousX, e.z - previousZ);
    if (mv > 0 && mv < 1.5) {
      e.stepD = (e.stepD || 0) + mv;
      if (e.stepD > 0.74) { e.stepD = 0; playHumanStep(e.x, e.z); }
    }
    e.rasp = (e.rasp || 0) - dt;
    if (e.rasp <= 0 && nd < 6 && !state.hiding) {
      e.rasp = 2.4 + Math.random();
      playHumanStep(e.x, e.z, 0.5);
    }
  }

  if (!breaking && !inBeam && nd < 2.3 && !(e.react > 0.4) && hasLineOfSight(p.x, p.z, e.x, e.z)) {
    if (!(e.closeFor > 0)) {
      say("He's right here.", 1400);
      playHumanStep(e.x, e.z, 1.5);
    }
    e.closeFor = (e.closeFor || 0) + dt;
    if (e.closeFor >= 0.9 && nd < ENTITY_CATCH_DIST) {
      caughtByEntity();
      return;
    }
  } else {
    e.closeFor = 0;
  }

  const fear = near * (inBeam ? 0.6 : 1);
  setFear(fear);
  entityTension = Math.min(1, near * 1.05 + k * 0.25);
  e.beat -= dt;
  if (e.beat <= 0 && fear > 0.05) {
    playHeartbeat(fear);
    e.beat = 1.3 - fear * 0.85 - k * 0.2;
  }
}

document.getElementById("caught-retry-button").addEventListener("click", () => {
  document.getElementById("caught-overlay").classList.add("hidden");
  // dying starts the whole run over: outside the building, no lights, no flashlight, nothing
  resetRun();
  enterExplore();
});

document.getElementById("caught-leave-button").addEventListener("click", () => {
  document.getElementById("caught-overlay").classList.add("hidden");
  resetRun();
  state.phase = "title";
  showScreen("screen-title");
});

// ---- pop-out scares -----------------------------------------------------------------
function clearScares() {
  scareActive.forEach((a) => scene.remove(a.mesh));
  scareActive = [];
  scareBlackout = 0;
}
function playBang() {
  loudT = 1.2;
  if (!audioReady()) return;
  const t = audioCtx.currentTime;
  const n = audioCtx.createBufferSource();
  const lp = audioCtx.createBiquadFilter();
  const ng = audioCtx.createGain();
  n.buffer = noiseBuf;
  n.loop = true;
  lp.type = "lowpass";
  lp.frequency.value = 900;
  ng.gain.setValueAtTime(0.5, t);
  ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.45);
  n.connect(lp).connect(ng).connect(audioCtx.destination);
  n.start(t);
  n.stop(t + 0.5);
  const o = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  o.frequency.setValueAtTime(90, t);
  o.frequency.exponentialRampToValueAtTime(30, t + 0.35);
  g.gain.setValueAtTime(0.5, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.4);
  o.connect(g).connect(audioCtx.destination);
  o.start(t);
  o.stop(t + 0.45);
}
// ---- creepier sounds ---------------------------------------------------------------
// a slow, wet, detuned growl with a tremor in it
function playGrowl(vol) {
  if (!audioReady()) return;
  const t = audioCtx.currentTime, v = vol || 1;
  const g = audioCtx.createGain(), lp = audioCtx.createBiquadFilter(), trem = audioCtx.createOscillator(), tg = audioCtx.createGain();
  lp.type = "lowpass"; lp.frequency.setValueAtTime(420, t); lp.frequency.exponentialRampToValueAtTime(140, t + 1.6);
  trem.frequency.value = 23; tg.gain.value = 0.35; trem.connect(tg).connect(g.gain);
  g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.28 * v, t + 0.25); g.gain.exponentialRampToValueAtTime(0.0001, t + 1.7);
  [58, 61.5, 87].forEach((f, i) => {
    const o = audioCtx.createOscillator();
    o.type = i === 2 ? "triangle" : "sawtooth";
    o.frequency.setValueAtTime(f * 1.4, t); o.frequency.exponentialRampToValueAtTime(f * 0.8, t + 1.6);
    o.connect(lp); o.start(t); o.stop(t + 1.75);
  });
  trem.start(t); trem.stop(t + 1.75);
  lp.connect(g).connect(audioCtx.destination);
}
// a breathy whisper that never quite makes words: formant-swept noise
function playWhisper(vol, output) {
  if (!audioReady(Boolean(output))) return;
  const t = audioCtx.currentTime, v = vol || 1;
  for (let k = 0; k < 4; k++) {
    const at = t + k * 0.28 + Math.random() * 0.12;
    const n = audioCtx.createBufferSource(), bp = audioCtx.createBiquadFilter(), bp2 = audioCtx.createBiquadFilter(), g = audioCtx.createGain();
    n.buffer = noiseBuf; n.loop = true;
    bp.type = "bandpass"; bp.Q.value = 6; bp.frequency.setValueAtTime(700 + Math.random() * 500, at); bp.frequency.linearRampToValueAtTime(1500 + Math.random() * 1500, at + 0.22);
    bp2.type = "highpass"; bp2.frequency.value = 500;
    g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(0.1 * v, at + 0.07); g.gain.exponentialRampToValueAtTime(0.0001, at + 0.25);
    n.connect(bp).connect(bp2).connect(g).connect(output || audioCtx.destination);
    n.start(at); n.stop(at + 0.27);
  }
}
// something sucks the air out of the room as it leaves
function playVanish() {
  if (!audioReady()) return;
  const t = audioCtx.currentTime;
  const n = audioCtx.createBufferSource(), lp = audioCtx.createBiquadFilter(), g = audioCtx.createGain();
  n.buffer = noiseBuf; n.loop = true;
  lp.type = "lowpass"; lp.frequency.setValueAtTime(3000, t); lp.frequency.exponentialRampToValueAtTime(90, t + 0.7);
  g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.22, t + 0.05); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.8);
  n.connect(lp).connect(g).connect(audioCtx.destination);
  n.start(t); n.stop(t + 0.85);
  const o = audioCtx.createOscillator(), og = audioCtx.createGain();
  o.type = "sine"; o.frequency.setValueAtTime(52, t); o.frequency.exponentialRampToValueAtTime(30, t + 0.6);
  og.gain.setValueAtTime(0.3, t); og.gain.exponentialRampToValueAtTime(0.0001, t + 0.7);
  o.connect(og).connect(audioCtx.destination); o.start(t); o.stop(t + 0.75);
}

// ---- watchers: they never attack. They stand where you can't quite see them, and are gone when you look. ----
const watchers = { cur: null, cd: 14, lookT: 0, life: 0, lvl: -1 };
function makeWatcher(level) {
  const g = new THREE.Group();
  if (level === 0) { // ground floor: the tall pale shroud, seen at the far end of a room
    const a = makeApparition();
    g.add(a.mesh || a);
    return g;
  }
  const pale = new THREE.MeshStandardMaterial({ color: 0xcfc9b8, roughness: 0.8, emissive: 0x1a1a18 });
  const blk = new THREE.MeshBasicMaterial({ color: 0x000000 });
  const eye = new THREE.MeshBasicMaterial({ color: level === 2 ? 0xff3a22 : 0xffffff });
  if (level === 1) { // upstairs: a long pale face leaning out of the dark, too high and too thin
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.14, 12, 10), pale);
    head.scale.set(0.75, 1.7, 0.8); head.position.set(0, 1.75, 0); g.add(head);
    [-0.05, 0.05].forEach((x) => { const e = new THREE.Mesh(new THREE.SphereGeometry(0.03, 8, 6), blk); e.scale.set(0.8, 1.6, 0.6); e.position.set(x, 1.82, 0.1); g.add(e); });
    const m = new THREE.Mesh(new THREE.SphereGeometry(0.035, 8, 6), blk); m.scale.set(1, 2.4, 0.5); m.position.set(0, 1.62, 0.1); g.add(m);
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.05, 1.1, 8), pale); neck.position.set(0, 1.1, 0); g.add(neck);
    const body = new THREE.Mesh(new THREE.ConeGeometry(0.3, 1.2, 8, 1, true), new THREE.MeshStandardMaterial({ color: 0x08080a, side: THREE.DoubleSide })); body.position.y = 0.6; g.add(body);
  } else { // basement: a crouched shape, and only its eyes show
    const sh = new THREE.Mesh(new THREE.SphereGeometry(0.3, 10, 8), new THREE.MeshStandardMaterial({ color: 0x0a0a0a, roughness: 1 }));
    sh.scale.set(1, 1.3, 0.8); sh.position.y = 0.45; g.add(sh);
    [-0.07, 0.07].forEach((x) => { const e = new THREE.Mesh(new THREE.SphereGeometry(0.018, 6, 6), eye); e.position.set(x, 0.62, 0.2); g.add(e); });
    const glow = new THREE.PointLight(0xff2a14, 0.35, 2.5, 2); glow.position.set(0, 0.62, 0.3); g.add(glow);
  }
  return g;
}
function vanishWatcher(quiet) {
  const w = watchers;
  if (!w.cur) return;
  scene.remove(w.cur);
  w.cur = null;
  w.cd = 22 + Math.random() * 28;
  if (!quiet) { playVanish(); if (Math.random() < 0.5) playWhisper(0.5); }
}
function updateWatchers(dt) {
  const w = watchers;
  if (levelOf(yawObject.position.x) < 2) { if (w.cur) vanishWatcher(true); return; }
  if (state.phase !== "explore" || state.flags.tut === "open" || state.flags.finale || state.transition || state.activeNpc) { if (w.cur) vanishWatcher(true); return; }
  const p = yawObject.position, lvl = levelOf(p.x);
  if (w.cur && lvl !== w.lvl) vanishWatcher(true);
  if (!state.inventory.flashlight && lvl === 0 && !state.flags.powerOn) return; // nothing watches before you've even gone in
  if (isOutside()) { if (w.cur) vanishWatcher(true); return; }
  const fx = -Math.sin(yawObject.rotation.y), fz = -Math.cos(yawObject.rotation.y);
  if (!w.cur) {
    w.cd -= dt;
    if (w.cd > 0 || sinceScare() < 8 || !directorAllow("watcher")) return;
    for (let i = 0; i < 24; i++) { // find a spot 6-13 m away, in line of sight, behind or beside you
      const a = Math.random() * Math.PI * 2, r = 6 + Math.random() * 7;
      const x = p.x + Math.cos(a) * r, z = p.z + Math.sin(a) * r;
      if (levelOf(x) !== lvl || isWall(x, z) || !canStand(x, z) || !hasLineOfSight(p.x, p.z, x, z)) continue;
      const dx = x - p.x, dz = z - p.z, d = Math.hypot(dx, dz);
      if ((dx * fx + dz * fz) / d > 0.35) continue; // not where you're looking right now
      const m = makeWatcher(lvl);
      m.position.set(x, 0, z);
      m.rotation.y = Math.atan2(-dx, -dz);
      scene.add(m);
      Object.assign(w, { cur: m, lookT: 0, life: 0, lvl, x, z });
      directorSpend("watcher");
      if (Math.random() < 0.6) playWhisper(0.35);
      return;
    }
    w.cd = 4; // nowhere good to stand this time; try again soon
    return;
  }
  w.life += dt;
  const dx = w.x - p.x, dz = w.z - p.z, d = Math.hypot(dx, dz) || 1;
  w.cur.rotation.y = Math.atan2(-dx, -dz); // keeps its face on you
  const seen = (dx * fx + dz * fz) / d > Math.cos(0.5) && hasLineOfSight(p.x, p.z, w.x, w.z);
  w.lookT = seen ? w.lookT + dt : 0;
  if (w.lookT > 0.2 || d < 2.8 || w.life > 40) { if (w.lookT > 0.2 || d < 2.8) joltCamera(0.45); vanishWatcher(false); }
}
function playSkitter() {
  if (!audioReady()) return;
  const t = audioCtx.currentTime;
  for (let i = 0; i < 9; i++) {
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = "square";
    o.frequency.value = 1500 + Math.random() * 1800;
    const at = t + i * 0.07 + Math.random() * 0.03;
    g.gain.setValueAtTime(0.05, at);
    g.gain.exponentialRampToValueAtTime(0.0001, at + 0.04);
    o.connect(g).connect(audioCtx.destination);
    o.start(at);
    o.stop(at + 0.05);
  }
}

// a pale, tall figure in a dark shroud; always turns to face you
function makeApparition() {
  const g = new THREE.Group();
  const shroud = new THREE.MeshStandardMaterial({ color: 0x0a0a0c, roughness: 1, side: THREE.DoubleSide });
  const skin = new THREE.MeshStandardMaterial({ color: 0xc8c4b4, roughness: 0.8, emissive: 0x1c1c1a });
  const black = new THREE.MeshBasicMaterial({ color: 0x000000 });
  const eyeMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
  const body = new THREE.Mesh(new THREE.ConeGeometry(0.42, 1.7, 10, 1, true), shroud);
  body.position.y = 0.85;
  g.add(body);
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.13, 10, 8), skin);
  head.scale.set(0.8, 1.5, 0.9);
  head.position.set(0, 1.85, 0.05);
  g.add(head);
  [-0.05, 0.05].forEach((x) => {
    const sock = new THREE.Mesh(new THREE.SphereGeometry(0.035, 6, 6), black);
    sock.position.set(x, 1.9, 0.15);
    g.add(sock);
    const eye = new THREE.Mesh(new THREE.SphereGeometry(0.01, 6, 6), eyeMat);
    eye.position.set(x, 1.9, 0.18);
    g.add(eye);
  });
  const mouth = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.16, 0.02), black);
  mouth.position.set(0, 1.74, 0.15);
  g.add(mouth);
  [-1, 1].forEach((s) => {
    const arm = new THREE.Mesh(new THREE.BoxGeometry(0.035, 1.25, 0.035), skin);
    arm.position.set(s * 0.26, 1.15, 0.12);
    arm.rotation.z = s * 0.08;
    g.add(arm);
  });
  return g;
}
function makeCrawler() {
  const g = new THREE.Group();
  const skin = new THREE.MeshStandardMaterial({ color: 0xb8b4a4, roughness: 0.8, emissive: 0x161614 });
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.14, 0.6), skin);
  body.position.y = 0.3;
  g.add(body);
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.1, 8, 6), skin);
  head.position.set(0, 0.34, 0.42);
  g.add(head);
  const eye = new THREE.Mesh(new THREE.SphereGeometry(0.02, 6, 6), new THREE.MeshBasicMaterial({ color: 0xff2a14 }));
  eye.position.set(0, 0.37, 0.5);
  g.add(eye);
  g.userData.limbs = [];
  [[-1, 0.2], [1, 0.2], [-1, -0.2], [1, -0.2]].forEach(([s, z]) => {
    const limb = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.4, 0.03), skin);
    limb.position.set(s * 0.22, 0.2, z);
    limb.rotation.z = s * 0.5;
    g.add(limb);
    g.userData.limbs.push(limb);
  });
  return g;
}
function makeSack() {
  const g = new THREE.Group();
  const cloth = new THREE.MeshStandardMaterial({ color: 0x6a665a, roughness: 1 });
  const bundle = new THREE.Mesh(new THREE.BoxGeometry(0.4, 1.0, 0.3), cloth);
  g.add(bundle);
  const rope = new THREE.Mesh(new THREE.BoxGeometry(0.02, 1.2, 0.02), new THREE.MeshStandardMaterial({ color: 0x2a2018 }));
  rope.position.y = 1.0;
  g.add(rope);
  const hand = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.4, 0.05), new THREE.MeshStandardMaterial({ color: 0xc4bfae }));
  hand.position.set(0.24, -0.35, 0);
  g.add(hand);
  return g;
}

function altScare(sc) { // second sighting of the same kind: from behind, or from the other end, never the same picture twice
  const p = yawObject.position, yw = yawObject.rotation.y, fx = -Math.sin(yw), fz = -Math.cos(yw);
  if (sc.kind === "lurker" || sc.kind === "slam") {
    for (const d of [3.0, 2.4, 3.6]) { const x = p.x - fx * d, z = p.z - fz * d; if (canStand(x, z)) return { ...sc, kind: "lurker", at: { x, z }, delay: 1.1, life: 1.4, near: 1.2 }; }
  } else if (sc.kind === "crawler" && sc.to) return { ...sc, at: sc.to, to: sc.at, dur: (sc.dur || 1.2) * 1.6 };
  return sc;
}
function startScare(sc) {
  const seen = state.flags.seenKind || (state.flags.seenKind = {});
  if (seen[sc.kind]) sc = altScare(sc);
  seen[sc.kind] = true;
  const a = { sc, t: 0, state: "wait", vy: 0 };
  const floorY = floorHeight(sc.at.x, sc.at.z);
  if (sc.kind === "lurker" || sc.kind === "slam") {
    a.mesh = makeApparition();
    a.mesh.position.set(sc.at.x, floorY, sc.at.z);
    a.mesh.visible = false;
    if (sc.kind === "slam") {
      playBang();
      scareBlackout = sc.delay || 0.8;
    }
  } else if (sc.kind === "crawler") {
    a.mesh = makeCrawler();
    a.mesh.position.set(sc.at.x, floorY, sc.at.z);
    playSkitter();
  } else {
    a.mesh = makeSack();
    a.mesh.position.set(sc.at.x, 2.35, sc.at.z);
    a.state = "hang";
  }
  scene.add(a.mesh);
  scareActive.push(a);
}

function updateScares(dt) {
  if (state.phase !== "explore") return;
  const p = yawObject.position;
  const lvl = levelOf(p.x);
  scareBlackout = Math.max(0, scareBlackout - dt);
  if (state.flags.powerOn && !state.transition) {
    if (!state.flags.scares) state.flags.scares = {};
    SCARES.forEach((sc) => {
      if (sc.level !== lvl || state.flags.scares[sc.id]) return;
      if (Math.hypot(p.x - sc.trigger.x, p.z - sc.trigger.z) < sc.trigger.r) {
        state.flags.scares[sc.id] = true;
        if (lvl === 2) startScare(sc);
        else {
          playHumanStep(sc.at.x, sc.at.z, 1.4);
          afterGameplay(() => playHumanStep(sc.at.x + 0.35, sc.at.z, 0.9), 330);
        }
      }
    });
  }
  for (let i = scareActive.length - 1; i >= 0; i--) {
    const a = scareActive[i];
    const sc = a.sc;
    a.t += dt;
    const m = a.mesh;
    let dead = false;
    if (sc.kind === "lurker" || sc.kind === "slam") {
      const d = Math.hypot(p.x - sc.at.x, p.z - sc.at.z);
      if (a.state === "wait" && a.t >= (sc.delay || 0)) {
        a.state = "shown";
        a.shownAt = a.t;
        m.visible = true;
      }
      if (a.state === "shown") {
        m.rotation.y = Math.atan2(p.x - sc.at.x, p.z - sc.at.z);
        if (d < (sc.near || 2.8) || a.t - a.shownAt > (sc.life || 5)) {
          a.state = "going";
          a.goneAt = a.t;
          if (d < (sc.near || 2.8) + 0.5) playSting();
        }
      }
      if (a.state === "going") {
        // it flickers out
        const k = (a.t - a.goneAt) / 0.3;
        m.visible = Math.random() > k;
        if (k >= 1) dead = true;
      }
      if (lvl !== sc.level) dead = true;
    } else if (sc.kind === "crawler") {
      const k = Math.min(1, a.t / sc.dur);
      m.position.x = sc.at.x + (sc.to.x - sc.at.x) * k;
      m.position.z = sc.at.z + (sc.to.z - sc.at.z) * k;
      m.rotation.y = Math.atan2(sc.to.x - sc.at.x, sc.to.z - sc.at.z);
      m.userData.limbs.forEach((l, j) => (l.rotation.x = Math.sin(a.t * 30 + j * 1.6) * 0.7));
      if (k >= 1) dead = true;
    } else {
      // drop
      if (a.state === "hang") {
        m.rotation.y += Math.sin(a.t * 2) * dt * 0.5;
        if (Math.hypot(p.x - sc.at.x, p.z - sc.at.z) < 2.0 || a.t > 9) a.state = "fall";
      } else if (a.state === "fall") {
        a.vy -= 16 * dt;
        m.position.y += a.vy * dt;
        if (m.position.y <= 0.55) {
          m.position.y = 0.55;
          m.rotation.z = 1.35; // it lands on its side
          a.state = "down";
          a.downAt = a.t;
          playBang();
        }
      } else if (a.t - a.downAt > 7) dead = true;
    }
    if (dead) {
      scene.remove(m);
      scareActive.splice(i, 1);
    }
  }
  // flickering emergency lights and swaying chains
  const T = gameplayMs / 1000;
  flickerLights.forEach((f) => {
    const n = Math.sin(T * 23 + f.phase) * Math.sin(T * 7.3 + f.phase * 2);
    f.light.intensity = f.base * (n > 0.55 ? 0.1 : 0.75 + 0.25 * Math.sin(T * 3 + f.phase));
    if (f.mat) f.mat.color.setScalar(n > 0.55 ? 0.15 : 1);
  });
  swayers.forEach((s) => {
    s.grp.rotation.z = Math.sin(T * 0.9 + s.phase) * 0.08;
    s.grp.rotation.x = Math.sin(T * 0.7 + s.phase * 1.7) * 0.06;
  });
}

// ---- the cellar maze: lever gate, wall decor, and the husks that live in it ------------------------
const LEVER_COLORS = [0xc02a22, 0x2a54c8, 0xd6b624];
function wallSpot(c, r, side, off) {
  if (side === "N") return { x: c + 0.5, z: r + off, ry: 0 };
  if (side === "S") return { x: c + 0.5, z: r + 1 - off, ry: Math.PI };
  if (side === "W") return { x: c + off, z: r + 0.5, ry: Math.PI / 2 };
  return { x: c + 1 - off, z: r + 0.5, ry: -Math.PI / 2 };
}
function closedSides(c, r) {
  const out = [];
  [["N", 0, -1], ["S", 0, 1], ["W", -1, 0], ["E", 1, 0]].forEach(([s, dc, dr]) => {
    if (MAP[r + dr] && MAP[r + dr][c + dc] === 1) out.push(s);
  });
  return out;
}
function drawEyesTex(seed) {
  const c = document.createElement("canvas");
  c.width = 256; c.height = 128;
  const x = c.getContext("2d");
  let s = seed * 9301 + 49297;
  const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  for (let i = 0; i < 14; i++) {
    const ex = 20 + rnd() * 216, ey = 16 + rnd() * 96, w = 10 + rnd() * 14;
    x.fillStyle = "#cfc6a8"; x.beginPath(); x.ellipse(ex, ey, w, w * 0.45, 0, 0, 6.3); x.fill();
    x.fillStyle = "#7a1010"; x.beginPath(); x.arc(ex + (rnd() - 0.5) * w * 0.4, ey, w * 0.32, 0, 6.3); x.fill();
    x.fillStyle = "#050202"; x.beginPath(); x.arc(ex, ey, w * 0.14, 0, 6.3); x.fill();
  }
  return c;
}
function drawHandsTex(seed) {
  const c = document.createElement("canvas");
  c.width = 128; c.height = 128;
  const x = c.getContext("2d");
  x.fillStyle = "#4a0a0a";
  for (let h = 0; h < 3; h++) {
    const hx = 22 + h * 38, hy = 56 + ((h * seed) % 3) * 8;
    x.beginPath(); x.ellipse(hx, hy + 18, 13, 16, 0.1 * h, 0, 6.3); x.fill();
    for (let f = 0; f < 4; f++) { x.fillRect(hx - 12 + f * 7, hy - 14 - (f % 3) * 4, 5, 22); }
    x.fillRect(hx - 22, hy + 6, 14, 6);
    x.fillRect(hx - 6, hy + 30, 8, 60); // a drip
  }
  return c;
}
function addCellarMaze() {
  if (typeof CELLAR === "undefined") return;
  const gate = CELLAR.gate;
  const gx = gate.c + 0.5;
  // iron gate: bars drop to the floor until the levers raise it; the lintel shows the colour order
  const bar = 0x2a2724;
  if (!state.flags.gateOpen) {
    for (let i = 0; i < 7; i++) addBox(0.05, 2.7, 0.05, gx, 1.35, gate.r + 0.1 + i * 0.133, bar);
    [0.4, 1.3, 2.2].forEach((y) => addBox(0.06, 0.06, 1.0, gx, y, gate.r + 0.5, bar));
  } else {
    for (let i = 0; i < 7; i++) addBox(0.05, 0.4, 0.05, gx, 2.5, gate.r + 0.1 + i * 0.133, bar);
  }
  addBox(0.14, 0.4, 1.0, gx, 2.7, gate.r + 0.5, 0x1e1b19);
  CELLAR.order.forEach((col, i) => addBox(0.03, 0.2, 0.2, gx - 0.09, 2.7, gate.r + 0.2 + i * 0.3, LEVER_COLORS[col]));
  const gl = new THREE.PointLight(0xffa850, 0.55, 3.6, 2);
  gl.position.set(gx - 0.6, 2.4, gate.r + 0.5);
  worldGroup.add(gl);
  flickerLights.push({ light: gl, base: 0.55, phase: 1.3 });
  // levers: coloured handles on the dead-end walls; pulled ones are down
  const seq = state.flags.leverSeq || [];
  CELLAR.levers.forEach((lv, i) => {
    const sp = wallSpot(lv.c, lv.r, lv.side, 0.04);
    const grp = new THREE.Group();
    grp.position.set(sp.x, 1.35, sp.z);
    grp.rotation.y = sp.ry;
    grp.add(new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.42, 0.04), new THREE.MeshStandardMaterial({ color: 0x2e2c2a, roughness: 0.7, metalness: 0.4 })));
    const arm = new THREE.Group();
    arm.position.z = 0.04;
    arm.rotation.x = seq.includes(i) ? 0.9 : -0.9;
    const stick = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.32, 0.035), new THREE.MeshStandardMaterial({ color: 0x77736c, metalness: 0.5, roughness: 0.5 }));
    stick.position.y = 0.16;
    const knob = new THREE.Mesh(new THREE.SphereGeometry(0.06, 10, 10), new THREE.MeshStandardMaterial({ color: LEVER_COLORS[lv.color], roughness: 0.5 }));
    knob.position.y = 0.34;
    if ((state.flags.leverFit || []).includes(i)) arm.add(stick, knob); // bare plate until a handle is fitted
    grp.add(arm);
    worldGroup.add(grp);
  });
  // eyes in the walls, handprints low down
  const handMat = new THREE.MeshStandardMaterial({ map: new THREE.CanvasTexture(drawHandsTex(2)), transparent: true, opacity: 0.28, roughness: 1, depthWrite: false });
  const decorCells = CELLAR.husks.concat(CELLAR.notes);
  decorCells.forEach((h, i) => {
    if (i % 3 !== 2) return;
    const sides = closedSides(h.c, h.r);
    if (!sides.length) return;
    const sp = wallSpot(h.c, h.r, sides[i % sides.length], 0.02);
    const m = new THREE.Mesh(new THREE.PlaneGeometry(0.95, 0.48), handMat);
    m.scale.set(0.8, 1.6, 1);
    m.position.set(sp.x, 0.85, sp.z);
    m.rotation.y = sp.ry;
    worldGroup.add(m);
  });
  // things hanging in the chamber, up where the flashlight finds them
  [[59.6, 8.8], [63.8, 10.7]].forEach(([x, z], i) => {
    const grp = new THREE.Group();
    grp.position.set(x, 3.0, z);
    const rope = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.5, 0.02), new THREE.MeshStandardMaterial({ color: 0x2a2018 }));
    rope.position.y = -0.25;
    const body = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.62, 0.2), new THREE.MeshStandardMaterial({ color: 0x5a5244, roughness: 1 }));
    body.position.y = -0.8;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.09, 10, 10), new THREE.MeshStandardMaterial({ color: 0xcbbfa6, roughness: 0.8 }));
    head.position.y = -0.44;
    grp.add(rope, body, head);
    worldGroup.add(grp);
    swayers.push({ grp, phase: i * 1.9 + 0.4 });
  });
}

// the husks: starved things that sleep in the maze. The light freezes them; the axe finishes them.
const HUSK_VARIANTS = [
  { name: "tall", s: 1.0, tint: 0x2f2b36, spd: 0.95, hp: 3, form: "tall" },
  { name: "short", s: 0.85, tint: 0xd8cfb4, spd: 1.5, hp: 1, form: "short" }, // small, bone white, quick
  { name: "eyes", s: 1.0, tint: 0x000000, spd: 0.9, hp: 1, form: "eyes" }, // big, bruised, slow and hard to put down
];
// "Mr. Grin": an original toy-shop horror. Tall and mustard-yellow with a stitched seam, button eyes and far too many teeth.
function makeGrinner() {
  const grp = new THREE.Group(), body = new THREE.Group();
  grp.add(body);
  const fur = new THREE.MeshStandardMaterial({ color: 0xc8a83a, roughness: 1 });
  const seam = new THREE.MeshBasicMaterial({ color: 0x1a1208 });
  const white = new THREE.MeshStandardMaterial({ color: 0xf2eedc, roughness: 0.5 });
  const black = new THREE.MeshBasicMaterial({ color: 0x050505 });
  const red = new THREE.MeshStandardMaterial({ color: 0x8a1018, roughness: 0.6, emissive: 0x200204 });
  const E = (rx, ry, rz, m, x, y, z, par) => { const o = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), m); o.scale.set(rx, ry, rz); o.position.set(x, y, z); (par || body).add(o); return o; };
  E(0.36, 0.62, 0.28, fur, 0, 1.2, 0);                         // torso
  E(0.4, 0.4, 0.3, fur, 0, 0.7, 0);                            // belly
  for (let i = 0; i < 6; i++) { const st = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.018, 0.02), seam); st.position.set(0, 1.5 - i * 0.14, 0.275); body.add(st); }
  const head = new THREE.Group(); head.position.set(0, 2.0, 0.02); body.add(head);
  E(0.34, 0.31, 0.3, fur, 0, 0, 0, head);
  [-0.12, 0.12].forEach((x) => { E(0.075, 0.075, 0.04, white, x, 0.1, 0.27, head); E(0.03, 0.03, 0.03, black, x, 0.1, 0.3, head); }); // button eyes
  E(0.24, 0.09, 0.05, red, 0, -0.1, 0.27, head);               // the mouth, a wide red slit
  for (let i = 0; i < 11; i++) {                               // two rows of small white teeth
    const x = -0.22 + i * 0.044;
    const up = new THREE.Mesh(new THREE.ConeGeometry(0.014, 0.06, 4), white); up.position.set(x, -0.06, 0.31); up.rotation.x = Math.PI; head.add(up);
    const dn = new THREE.Mesh(new THREE.ConeGeometry(0.014, 0.06, 4), white); dn.position.set(x + 0.02, -0.14, 0.31); head.add(dn);
  }
  [-0.3, 0.3].forEach((x) => E(0.1, 0.12, 0.05, fur, x, 0.27, 0, head)); // ears
  const arms = [];
  [-1, 1].forEach((sd) => {
    const sh = new THREE.Group(); sh.position.set(sd * 0.4, 1.65, 0); body.add(sh);
    const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.045, 1.45, 8), fur); arm.position.y = -0.72; sh.add(arm);
    E(0.1, 0.13, 0.08, white, 0, -1.5, 0, sh);                 // mitten
    arms.push(sh);
  });
  [-0.17, 0.17].forEach((x) => { const lg = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.08, 0.5, 8), fur); lg.position.set(x, 0.25, 0); body.add(lg); });
  grp.userData = { skin: fur, arms, head, body };
  return grp;
}
function animateGrinner(ud, t) {
  ud.arms.forEach((a, i) => { a.rotation.x = Math.sin(t * 7 + i * Math.PI) * 0.7; a.rotation.z = (i ? -1 : 1) * (0.12 + Math.abs(Math.sin(t * 3.5)) * 0.1); });
  ud.body.rotation.z = Math.sin(t * 3.5) * 0.06;
  ud.head.rotation.z = Math.sin(t * 1.9) * 0.18; // the head lolls from side to side
}
function spawnGrinner() {
  if (state.flags.grinner || typeof husks === "undefined") return;
  state.flags.grinner = true;
  const p = yawObject.position;
  if (levelOf(p.x) !== 2) return;
  let sx = null, sz = null;
  for (let i = 0; i < 80 && sx === null; i++) {
    const a = Math.random() * Math.PI * 2, r = 7 + Math.random() * 8;
    const x = p.x + Math.cos(a) * r, z = p.z + Math.sin(a) * r;
    if (levelOf(x) !== 2 || isWall(x, z) || !canStand(x, z)) continue;
    if (!entityPath(x, z, p.x, p.z)) continue;
    sx = x; sz = z;
  }
  if (sx === null) return;
  const mesh = makeGrinner();
  mesh.position.set(sx, 0, sz);
  scene.add(mesh);
  husks.push({ mesh, boss: true, v: null, tint: 0xc8a83a, spd: 1.15, grace: 1.6, x: sx, z: sz, kind: "walk", hp: 6, mode: "awake", frozen: 0, stun: 0, wake: 0, y: 0, vy: 0, t: 0, trig: 0, path: null, repath: 0 });
  markScare(); joltCamera(1.4); playBang(); playGrowl(1.4); playWhisper(0.6);
  scareBlackout = 0.8; doorShake = 0.5;
}

// ---- basement creatures: low-poly, flat-shaded, sickly colours; four bodies, none of them friendly ----
const TOON_CFG = { // torso [rx, ry, rz, y], head [r, y, stretch], shoulders [x, y], arm segments, leg length, sockets
  tall: { tor: [0.1, 0.8, 0.08, 1.7], hd: [0.11, 2.62, 1.6], sh: [0.13, 2.4], up: 1.2, lo: 1.35, leg: 1.4, sock: 1, hz: 0.16, fing: 5, clen: 0.36 }, // nearly touches the ceiling; its fingers drag the floor
  short: { tor: [0.2, 0.16, 0.18, 0.38], hd: [0.23, 0.74, 1.0], sh: [0.2, 0.5], up: 0.22, lo: 0.3, leg: 0.22, sock: 1 }, // knee-high, nearly all head
};
function makeToon(v) {
  const s = v.s, form = v.form, C = TOON_CFG[form];
  const grp = new THREE.Group(), body = new THREE.Group();
  grp.add(body);
  const mk = (c) => new THREE.MeshStandardMaterial({ color: c, roughness: 1, flatShading: true });
  const skin = mk(v.tint), dark = mk(0x140f0f), glow = new THREE.MeshBasicMaterial({ color: 0xffe27a });
  const ud = { toon: true, form, skin, limbsT: [], eyes: [], head: null, body, root: grp, s, thread: null, top: 1.7 * s };
  const P = (geo, m, x, y, z, par) => { const o = new THREE.Mesh(geo, m); o.position.set(x * s, y * s, z * s); (par || body).add(o); return o; };
  const ball = (r) => new THREE.IcosahedronGeometry(r * s, 0), tube = (a, b, l) => new THREE.CylinderGeometry(a * s, b * s, l * s, 5);
  const limb = (side, x, y, z, up, lo, th) => {
    const sh = new THREE.Group(); sh.position.set(x * s, y * s, z * s); body.add(sh);
    P(tube(th, th * 0.8, up), skin, 0, -up / 2, 0, sh);
    const el = new THREE.Group(); el.position.set(0, -up * s, 0); sh.add(el);
    P(tube(th * 0.8, th * 0.4, lo), skin, 0, -lo / 2, 0, el);
    const nf = (C && C.fing) || 3, cl = (C && C.clen) || 0.14;
    for (let f = 0; f < nf; f++) { const c = P(new THREE.ConeGeometry((nf > 3 ? 0.008 : 0.014) * s, cl * s, 4), dark, (f - (nf - 1) / 2) * (nf > 3 ? 0.02 : 0.025), -lo - cl / 2 + 0.02, 0.02, el); c.rotation.x = Math.PI; } // claws: long spidery fingers on the tall one
    ud.limbsT.push({ sh, el, side });
  };
  const eyes = (par, r, y, n) => { // glowing pinpoints; some have black sockets round them
    for (let i = 0; i < n; i++) {
      const x = (n === 2 ? (i ? 1 : -1) * 0.42 : (i - (n - 1) / 2) * 0.3) * r, ey = (y + (n > 2 ? ((i * 7) % 3) * 0.04 - 0.04 : 0.1) * r / 0.14);
      if (C && C.sock) P(ball(r * 0.34), dark, x / s, ey / s, r * 0.82 / s, par);
      const e = P(ball(r * 0.14), glow, x / s, ey / s, r * 0.95 / s, par); ud.eyes.push(e);
    }
  };
  const bone = new THREE.MeshBasicMaterial({ color: 0xc9c3ad });
  // a wrong, too-wide grin: a dark mouth with two rows of needle teeth; curve > 0 turns the corners up
  const grin = (par, R, yc, span, n, curve, len, rad) => {
    const mo = P(ball(1), dark, 0, yc, R * 0.8, par); mo.scale.set(span * 1.12, len * 1.9 + curve * 0.6, R * 0.3);
    for (let i = 0; i < n; i++) {
      const t = (i / (n - 1)) * 2 - 1, x = t * span, y = yc + t * t * curve, z = R * 0.8 + R * 0.12 * (1 - t * t);
      const up = P(new THREE.ConeGeometry(rad * s, len * s, 4), bone, x, y + len * 0.55, z, par); up.rotation.x = Math.PI;
      P(new THREE.ConeGeometry(rad * s, len * 0.8 * s, 4), bone, x, y - len * 0.5, z, par);
    }
  };
  if (C) {
    const [rx, ry, rz, ty] = C.tor;
    P(ball(1), skin, 0, ty, 0).scale.set(rx * s, ry * s, rz * s);
    const hd = new THREE.Group(); hd.position.set(0, C.hd[1] * s, (C.hz || 0.04) * s); body.add(hd); ud.head = hd;
    P(ball(C.hd[0]), skin, 0, 0, 0, hd).scale.y = C.hd[2];
    eyes(hd, C.hd[0] * s, 0, 2);
    if (form === "tall") {
      grin(hd, C.hd[0], -C.hd[0] * 0.95, C.hd[0] * 0.62, 7, 0.03, 0.06, 0.006);
      const nk = P(tube(0.03, 0.045, 0.5), skin, 0, 2.38, 0.07); nk.rotation.x = 0.32; // a long neck that hangs the head forward
      for (let k = 0; k < 6; k++) { // ribs show through
        const y = 1.15 + k * 0.17, f = Math.sqrt(Math.max(0.05, 1 - Math.pow((y - ty) / ry, 2)));
        P(new THREE.BoxGeometry(rx * 2.15 * f * s, 0.016 * s, rz * 2.5 * f * s), dark, 0, y, 0);
      }
    } else grin(hd, C.hd[0], -C.hd[0] * 0.5, C.hd[0] * 0.78, 9, C.hd[0] * 0.3, 0.05, 0.012); // short: a head that is nearly all smile
    [-1, 1].forEach((sd) => {
      limb(sd, sd * C.sh[0], C.sh[1], 0, C.up, C.lo, form === "tall" ? 0.028 : 0.035);
      P(tube(0.045, 0.03, C.leg), skin, sd * 0.07, C.leg / 2, 0);
      if (form === "tall") P(new THREE.BoxGeometry(0.07 * s, 0.025 * s, 0.26 * s), dark, sd * 0.07, 0.012, 0.09); // long flat feet
    });
    ud.top = C.hd[1] * s + C.hd[0] * s;
  } else if (form === "eyes") { // nothing but two eyes in the dark
    [-1, 1].forEach((sd) => { const e = P(ball(0.07), glow, sd * 0.12, 1.55, 0); e.scale.set(1.5, 0.7, 0.6); ud.eyes.push(e); });
    for (let i = 0; i < 9; i++) { // and, below them, a crescent of small teeth
      const t = (i / 8) * 2 - 1, c = P(new THREE.ConeGeometry(0.008 * s, 0.05 * s, 4), bone, t * 0.2, 1.36 + t * t * 0.07, 0); c.rotation.x = Math.PI;
    }
    ud.top = 99;
  } else { // crawler: a low, wide body on four bent limbs with a cluster of eyes
    P(ball(1), skin, 0, 0.42, 0).scale.set(0.4 * s, 0.17 * s, 0.5 * s);
    for (let k = 0; k < 6; k++) { const z = -0.38 + k * 0.14, f = Math.sqrt(Math.max(0.05, 1 - Math.pow(z / 0.5, 2))); P(new THREE.ConeGeometry(0.03 * s, 0.14 * s, 4), dark, 0, 0.42 + 0.17 * f + 0.05, z); } // a ridge of spines
    const hd = new THREE.Group(); hd.position.set(0, 0.46 * s, 0.38 * s); body.add(hd); ud.head = hd;
    P(ball(0.2), skin, 0, 0, 0, hd).scale.set(1, 0.85, 1);
    eyes(hd, 0.2 * s, 0, 5);
    grin(hd, 0.2, -0.1, 0.13, 7, 0.02, 0.045, 0.008);
    [[-1, 0.3], [1, 0.3], [-1, 0], [1, 0], [-1, -0.3], [1, -0.3]].forEach(([sd, z]) => limb(sd, sd * 0.3, 0.42, z, 0.5, 0.55, 0.026)); // six long jointed legs
    ud.top = 0.65 * s;
  }
  const th = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 1, 4), dark);
  th.visible = false; grp.add(th); ud.thread = th;
  grp.userData = ud;
  return grp;
}
function animateToon(c, t, speed, near, frozen) {
  const ts = Math.floor(t * 10) / 10; // drawn "on twos": ten poses a second, a little too jerky
  const moving = speed > 0.5, crawl = c.form === "crawler";
  const bob = moving ? Math.abs(Math.sin(ts * 5.5)) : 0;
  c.body.position.y = bob * 0.07 * c.s;
  const tall = c.form === "tall";
  // slow unsettling sway, a lean towards you, and a shudder when the light hits it
  c.body.rotation.z = frozen ? Math.sin(t * 47) * 0.05 : Math.sin(ts * (tall ? 1.1 : 1.6)) * (tall ? 0.07 : 0.04);
  c.body.rotation.x = frozen ? -0.2 : (moving ? 0.1 : 0) + near * 0.08;
  if (c.head) {
    // the head holds a stare, then snaps to a wrong angle and back
    const snap = Math.sin(ts * 0.9 + c.s * 5) > 0.82;
    c.head.rotation.z = frozen ? Math.sin(t * 50) * 0.1 : snap ? 0.55 * Math.sign(Math.sin(ts * 0.3 + 1)) : Math.sin(ts * 1.7) * 0.12;
    c.head.rotation.y = frozen ? 0 : snap ? 0.5 : Math.sin(ts * 0.8) * 0.25;
    c.head.rotation.x = frozen ? -0.4 : snap ? 0.2 : 0.08;
  }
  c.limbsT.forEach((l, i) => {
    const ph = ts * 6 + i * Math.PI;
    const sw = frozen ? -1.1 : moving ? Math.sin(ph) * 0.7 : Math.sin(ts * 1.6 + i) * 0.1;
    l.sh.rotation.x = sw;
    l.sh.rotation.z = l.side * (crawl ? 1.15 : 0.12 + (frozen ? 0.9 : 0.05));
    l.el.rotation.x = -(0.4 + (frozen ? 0.5 : Math.max(0, Math.sin(ph)) * 0.5));
  });
  const k = frozen ? 1.8 : Math.sin(ts * 9) > 0.96 ? 0.1 : 1; // eyes flare in the light; a rare blink
  c.eyes.forEach((e) => e.scale.setScalar(k));
  if (c.thread) { // it can hang from the ceiling on a strand of ink
    const L = 3.0 - c.root.position.y - c.top;
    c.thread.visible = L > 0.1;
    if (L > 0.1) { c.thread.scale.y = L; c.thread.position.y = c.top + L / 2; }
  }
}
const INK_VARIANT = { name: "ink", s: 0.9, tint: 0x3d3752, spd: 1.1, hp: 2, form: "crawler" }; // a melted shape that climbs out of a puddle
function makeHuskMesh(v) {
  if (v && v.form) return makeToon(v);
  const m = makeCreature((v || HUSK_VARIANTS[0]).s);
  const sk = m.userData.skin;
  if (v && sk) {
    sk.color.set(v.tint);
    if (v.ink) { sk.map = null; sk.bumpMap = null; sk.roughness = 0.12; sk.metalness = 0.55; sk.needsUpdate = true; }
  }
  return m;
}
const inkMat = () => new THREE.MeshStandardMaterial({ color: 0x050507, roughness: 0.05, metalness: 0.6 });
function inkPuddle(x, z, r) {
  const m = new THREE.Mesh(new THREE.CircleGeometry(r, 18), inkMat());
  m.rotation.x = -Math.PI / 2;
  m.scale.set(1, 0.8 + Math.random() * 0.5, 1);
  m.rotation.z = Math.random() * 6;
  m.position.set(x, 0.014, z);
  return m;
}
// black ink pooling on the floor and dripping from the ceiling, down in the basement and along the upper corridor
function addInkDecor() {
  const lvl = levelOf(yawObject.position.x);
  if (lvl === 0) return;
  const [x0, x1, z0, z1] = lvl === 1 ? [22, 45, 5, 9] : [47, 68, 1, 12];
  let seed = lvl * 977;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const count = lvl === 1 ? 5 : 11;
  for (let i = 0, made = 0; i < 80 && made < count; i++) {
    const x = x0 + rnd() * (x1 - x0), z = z0 + rnd() * (z1 - z0), r = 0.25 + rnd() * 0.5;
    if (isWall(x, z) || isWall(x + r, z) || isWall(x - r, z) || isWall(x, z + r) || isWall(x, z - r)) continue;
    worldGroup.add(inkPuddle(x, z, r));
    if (rnd() < 0.6) { // a thick strand hanging down above it
      const len = 0.5 + rnd() * 1.1;
      const d = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.03, len, 6), inkMat());
      d.position.set(x, WALL_HEIGHT - len / 2, z);
      worldGroup.add(d);
      const bead = new THREE.Mesh(new THREE.SphereGeometry(0.035, 8, 6), inkMat());
      bead.position.set(x, WALL_HEIGHT - len - 0.02, z);
      worldGroup.add(bead);
    }
    made++;
  }
}
let dripT = 4;
// ---- noise, stamina bar, lockers to hide in --------------------------------
function noiseMul() {
  const moving = Math.hypot(moveVX, moveVZ) > 0.4;
  return loudT > 0 ? 1.8 : sprintK > 0.5 ? 1.6 : moving ? 0.8 : 0.5;
}
let hideEl = null, barEl = null, barFill = null;
// Strategic hiding: cover, a forward-only view, and collision-tested pass-by routes.
let hideStatus = null, hidingArt = null;
function getHidingArt() {
  if(hidingArt)return hidingArt;
  const material=color=>new THREE.MeshStandardMaterial({color,roughness:.9});
  hidingArt={box:new THREE.BoxGeometry(1,1,1),plane:new THREE.PlaneGeometry(1,1),wood:material(0x594635),metal:material(0x35453f),cupboard:material(0x454f50),dark:material(0x101613),handle:material(0x9d967b),label:new THREE.MeshStandardMaterial({map:makeSignTexture("HIDE","#28352d","#bec8af"),roughness:1})};return hidingArt;
}
function hidingPassPoints(h) {
  const fx=Math.round(-Math.sin(h.yaw)),fz=Math.round(-Math.cos(h.yaw)),candidates=[];
  for(let z=Math.floor(h.ly-3)+.5;z<h.ly+3.6;z++)for(let x=Math.floor(h.lx-3)+.5;x<h.lx+3.6;x++){
    const dx=x-h.lx,dz=z-h.ly,front=dx*fx+dz*fz,side=-dx*fz+dz*fx;
    if(front<.8||front>3||Math.abs(side)>1.6||levelOf(x)!==levelOf(h.x)||!canStand(x,z)||!cellFree(Math.floor(x),Math.floor(z))||!hasLineOfSight(h.x,h.y,x,z)||!entityPath(h.x,h.y,x,z))continue;
    candidates.push({x,z,side,score:Math.abs(front-1.5)+Math.abs(side)*.5});
  }
  candidates.sort((a,b)=>a.score-b.score);if(!candidates.length)return[];
  const center=candidates[0],left=candidates.filter(p=>p.side<center.side-.6).sort((a,b)=>a.score-b.score)[0],right=candidates.filter(p=>p.side>center.side+.6).sort((a,b)=>a.score-b.score)[0];
  return[left,center,right].filter(Boolean).map(({x,z})=>({x,z}));
}
function placeHidingCover(h) {
  const plan=h.hidePlan;if(!plan){h.disabled=true;return false;}
  const protectedPoints=[...ENTITY_SPAWNS_BY_LEVEL[levelOf(plan.x)],...(levelOf(plan.x)===2?CELLAR.husks.map(p=>[p.c+.5,p.r+.5]):[])].filter(([x,z])=>canStand(x,z));
  const tryPlace=(x,z,yaw)=>{
    const fx=Math.round(-Math.sin(yaw)),fz=Math.round(-Math.cos(yaw)),w=fx?.64:.8,d=fx?.8:.64,ex=x+fx*.85,ez=z+fz*.85,[x0,x1,z0,z1]=plan.zone;
    if(x-w/2<x0||x+w/2>x1||z-d/2<z0||z+d/2>z1||!isWall(x-fx*.46,z-fz*.46))return false;
    const rect={minX:x-w/2,maxX:x+w/2,minZ:z-d/2,maxZ:z+d/2,hidingCover:h.id};
    if(entityBlock.some(b=>rect.minX<b.maxX&&rect.maxX>b.minX&&rect.minZ<b.maxZ&&rect.maxZ>b.minZ))return false;
    for(let px=rect.minX;px<=rect.maxX+.001;px+=.1)for(let pz=rect.minZ;pz<=rect.maxZ+.001;pz+=.1)if(isWall(px,pz))return false;
    if(!canStand(ex,ez)||doorList().some(door=>Math.hypot(x-door.x,z-door.y)<1.0||Math.hypot(ex-door.x,ez-door.y)<.85))return false;
    if(HOTSPOTS.some(s=>!s.hide&&levelOf(s.x)===levelOf(x)&&Math.hypot(ex-s.x,ez-s.y)<.85)||ITEMS.some(it=>!it.hidden&&levelOf(it.x)===levelOf(x)&&Math.hypot(ex-it.x,ez-it.y)<1.22))return false;
    solids.push(rect);
    if(!canStand(ex,ez)||!cellFree(Math.floor(ex),Math.floor(ez))||protectedPoints.some(([px,pz])=>!canStand(px,pz))){solids.pop();return false;}
    const candidate={...h,lx:x,ly:z,yaw,x:ex,y:ez},points=hidingPassPoints(candidate);
    if(!points.length||!hidingDeparture({x:ex,z:ez},{fx:ex,fz:ez},points.at(-1).x,points.at(-1).z)){solids.pop();return false;}
    Object.assign(h,{lx:x,ly:z,x:ex,y:ez,yaw,passPoints:points,disabled:false,placed:true});return true;
  };
  if(h.placed&&tryPlace(h.lx,h.ly,h.yaw))return true;
  if(tryPlace(plan.x,plan.z,plan.yaw))return true;
  const candidates=[];
  for(let z=plan.zone[2]+.375;z<plan.zone[3]-.3;z+=.25)for(let x=plan.zone[0]+.375;x<plan.zone[1]-.3;x+=.25)for(const yaw of[plan.yaw,0,Math.PI/2,Math.PI,-Math.PI/2])candidates.push({x,z,yaw,score:Math.hypot(x-plan.x,z-plan.z)+(yaw===plan.yaw?0:.15)});
  candidates.sort((a,b)=>a.score-b.score);for(const p of candidates)if(tryPlace(p.x,p.z,p.yaw))return true;
  h.disabled=true;return false;
}
function hidingPath(sx,sz,gx,gz) {
  const original=state.doorsOpen;state.doorsOpen={...original};
  try{
    for(const door of doorList())if(!door.isFront&&!door.noClose&&!isServiceDoorLatched(door)&&levelOf(door.x)===levelOf(sx)&&(!door.locked||state.inventory[door.keyId]))state.doorsOpen[door.id]=true;
    return entityPath(sx,sz,gx,gz);
  }finally{state.doorsOpen=original;}
}
function hidingDeparture(e,hd,fromX,fromZ,stayAway=false) {
  const level=levelOf(e.x),range=level===0?[1,20]:level===1?[23,45]:[47,69],options=[];
  for(let z=1.5;z<12.5;z++)for(let x=range[0]+.5;x<range[1];x++){
    const distance=Math.hypot(x-hd.fx,z-hd.fz);
    if(distance<6.5||(stayAway&&Math.hypot(x-fromX,z-fromZ)<2)||!canStand(x,z)||!cellFree(Math.floor(x),Math.floor(z)))continue;
    const score=(!hasLineOfSight(hd.fx,hd.fz,x,z)?30:0)+Math.min(11,distance)-Math.hypot(x-fromX,z-fromZ)*.15;options.push({x,z,score});
  }
  options.sort((a,b)=>b.score-a.score);
  for(const goal of options){const path=hidingPath(fromX,fromZ,goal.x,goal.z);if(path&&(!stayAway||path.every(([x,z])=>Math.hypot(x+.5-hd.fx,z+.5-hd.fz)>4)))return goal;}
  return null;
}
function movePastHiding(e,dt,hunter) {
  const hd=state.hiding,valid=hd&&Number.isFinite(hd.fx),old=e.hidePass;
  if((!valid&&!old&&!(state.hideExitGrace>0))||state.phase!=="explore"||state.transition||state.activeNpc)return false;
  if(valid&&levelOf(e.x)!==levelOf(hd.fx))return false;
  if(!valid&&old&&old.stage==="patrol"&&!(state.hideExitGrace>0)){e.hidePass=null;if(hunter&&e.awareness)forgetHunterGoal(e);if(e.counterplay){e.counterplay.phase="idle";e.counterplay.goal=null;e.counterplay.memory=0;e.counterplay.cooldown=1.5;}return false;}
  if(!old||valid&&old.id!==hd.id){
    const shelter=valid?hd:{id:"exit",fx:yawObject.position.x,fz:yawObject.position.z,passPoints:[],actors:[]};
    let points=Math.hypot(e.x-shelter.fx,e.z-shelter.fz)<12?(shelter.passPoints||[]).filter(p=>hidingPath(e.x,e.z,p.x,p.z)):[];
    if(points.length>1&&Math.hypot(e.x-points.at(-1).x,e.z-points.at(-1).z)<Math.hypot(e.x-points[0].x,e.z-points[0].z))points=[...points].reverse();
    const last=points.at(-1)||{x:e.x,z:e.z},away=hidingDeparture(e,shelter,last.x,last.z);
    e.hidePass={id:shelter.id,fx:shelter.fx,fz:shelter.fz,points,index:0,goal:points[0]||away,away,stage:points.length?"pass":"depart",path:null,repath:0,step:0,stuck:0};
    e.path=null;e.chase=0;e.react=0;e.stare=0;e.noticed=0;
    if(hunter&&e.awareness){e.awareness.knownLocker=null;e.awareness.goal=null;e.awareness.memory=0;e.awareness.state="patrol";}
    if(e.counterplay){e.counterplay.attack=null;e.counterplay.goal=null;e.counterplay.memory=0;e.counterplay.phase="idle";}
    if(valid&&!hd.actors.includes(e))hd.actors.push(e);
  }
  const route=e.hidePass,shelter=valid?hd:{fx:route.fx,fz:route.fz};
  if(!route.goal&&route.stage==="patrol"&&valid){
    route.rest=Math.max(0,(route.rest||0)-dt);
    if(route.rest<=0){route.goal=hidingDeparture(e,shelter,e.x,e.z,true);route.rest=2;}
  }
  if(!route.goal)return true;
  if(Math.hypot(e.x-route.goal.x,e.z-route.goal.z)<.35){
    if(route.stage==="pass"&&++route.index<route.points.length)route.goal=route.points[route.index];
    else if(route.stage==="pass"){route.stage="depart";route.goal=route.away;}
    else{route.stage="patrol";route.goal=null;route.rest=2;}
    route.path=null;return true;
  }
  route.repath-=dt;
  if(!route.path||route.repath<=0){route.path=hidingPath(e.x,e.z,route.goal.x,route.goal.z);route.repath=.6;}
  if(!route.path){route.goal=hidingDeparture(e,shelter,e.x,e.z);route.stage="depart";return true;}
  if(route.path.length>1&&Math.hypot(e.x-route.path[1][0]-.5,e.z-route.path[1][1]-.5)<.18)route.path.shift();
  const next=route.path.length>1?{x:route.path[1][0]+.5,z:route.path[1][1]+.5}:route.goal;
  const door=doorAtCell(Math.floor(next.x),Math.floor(next.z));
  if(door&&!isDoorOpen(door)&&!door.isFront&&!isServiceDoorLatched(door)&&(!door.locked||state.inventory[door.keyId])&&Math.hypot(e.x-door.x,e.z-door.y)<1.6){state.doorsOpen[door.id]=true;playDoorCreak(door);}
  const dx=next.x-e.x,dz=next.z-e.z,distance=Math.hypot(dx,dz),ox=e.x,oz=e.z;
  if(distance>.01){const step=Math.min((hunter?1.5:1.35)*dt,distance);entityStep(e,dx/distance*step,dz/distance*step);e.facing=Math.atan2(dx,dz);}
  route.step-=dt;
  const moved=Math.hypot(e.x-ox,e.z-oz)>.001;route.stuck=moved?0:route.stuck+dt;
  if(moved&&route.step<=0){route.step=.55;playCreatureStep(e.x,e.z);}
  if(route.stuck>3){route.goal=hidingDeparture(e,shelter,e.x,e.z);route.stage="depart";route.path=null;route.stuck=0;}
  return true;
}

function ensureBars() {
  if (barEl) return;
  hideEl = document.createElement("div");
  hideEl.id = "hiding-view";
  hideEl.style.cssText = "position:fixed;inset:0;pointer-events:none;display:none;z-index:40;background:linear-gradient(#000 0 35%,transparent 35% 65%,#000 65% 100%),linear-gradient(90deg,#000 0 22%,transparent 22% 78%,#000 78% 100%);";
  const frame = document.createElement("div"); frame.style.cssText = "position:absolute;left:22%;right:22%;top:35%;bottom:35%;border:10px solid #252a26;box-sizing:border-box;box-shadow:inset 0 0 18px #000;";
  hideEl.appendChild(frame);
  hideStatus = document.createElement("div"); hideStatus.style.cssText = "position:absolute;top:70%;left:15%;right:15%;text-align:center;color:#c8ccbc;font:14px 'Courier New',monospace;";
  hideEl.appendChild(hideStatus); document.body.appendChild(hideEl);
  barEl = document.createElement("div"); barEl.style.cssText = "position:fixed;left:50%;bottom:9%;width:160px;height:5px;margin-left:-80px;background:rgba(0,0,0,.55);border-radius:3px;pointer-events:none;display:none;z-index:41;";
  barFill = document.createElement("div"); barFill.style.cssText = "height:100%;width:100%;border-radius:3px;background:#cfd3c9;"; barEl.appendChild(barFill); document.body.appendChild(barEl);
}
function updateBars(dt) {
  loudT = Math.max(0, loudT - dt); ensureBars();
  if (state.phase !== "explore" || state.hiding) { barEl.style.display = "none"; return; }
  barEl.style.display = stamina < 0.995 ? "block" : "none"; barFill.style.width = Math.max(0, stamina * 100) + "%"; barFill.style.background = exhausted ? "#c0443a" : "#cfd3c9";
}
function enterHide(h, restoring = false) {
  if (state.phase !== "explore" || state.transition || state.activeNpc || state.reach || state.flags.finale || !(h.hide || h.storageCover) || h.disabled || Math.hypot(yawObject.position.x-h.x,yawObject.position.z-h.y)>1.6) return;
  ensureBars(); hideHint();
  state.hiding = { id:h.id, fx:h.x, fz:h.y, lx:h.lx, lz:h.ly, yaw:h.yaw, passPoints:h.passPoints || [], light:state.flashlightOn, heldItem:state.held, crouch:state.crouch, time:0, quiet:0, ready:false, actors:[], sndT:2 };
  state.hideExitGrace = 0; state.flashlightOn = false; state.held = state.inventory.hands ? "hands" : null; state.swing = null; state.crouch = false; crouchK = 0;
  yawObject.position.set(h.lx,EYE_HEIGHT,h.ly); yawObject.rotation.y=h.yaw; camera.rotation.set(0,0,0); camera.position.y=-0.1;
  flashlightCurrentIntensity=0; flashlightLight.intensity=flashSpill.intensity=flashBounce.intensity=0; heldFlashlight.visible=heldAxe.visible=false;
  moveVX=moveVZ=0; keys.clear(); hideEl.style.display="block";
  if (!restoring) {
    state.hunterNoise=null; state.distract=null;
    if(state.entity?.awareness){forgetHunterGoal(state.entity);state.entity.hidePass=null;}
    husks.forEach(e=>{e.hidePass=null;});
    playDoorCreak({creak:.5,creakGain:.25,creakTone:1200,noLayers:true});
    updateHiding(0);
  }
}
function exitHide(silent) {
  const hd=state.hiding;if(!hd)return;
  state.hiding=null;state.hideExitGrace=hd.ready?2.5:.75;hideEl.style.display="none";
  yawObject.position.set(hd.fx,EYE_HEIGHT+floorHeight(hd.fx,hd.fz),hd.fz);yawObject.rotation.y=hd.yaw;camera.rotation.set(0,0,0);camera.position.y=0;
  state.held=hd.heldItem&&state.inventory[hd.heldItem]?hd.heldItem:(state.inventory.hands?"hands":null);state.flashlightOn=!!hd.light;state.crouch=hd.crouch;
  keys.clear();moveVX=moveVZ=0;stepZ=0;updateHeldFlashlight(0);
  if(!silent)playDoorCreak({creak:.5,creakGain:.25,creakTone:1200,noLayers:true});
}

// ---- throwing a can: it clangs where it lands and whatever hunts you goes to look instead ----
let thrown = [];
const canMat = new THREE.MeshStandardMaterial({ color: 0x8e8c84, roughness: 0.45, metalness: 0.7 });
function playClang() {
  if (!audioReady()) return;
  const t0 = audioCtx.currentTime;
  [0, 0.2, 0.36].forEach((dt, k) => {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain(), at = t0 + dt;
    o.type = "triangle"; o.frequency.setValueAtTime(1500 + Math.random() * 1300, at); o.frequency.exponentialRampToValueAtTime(700, at + 0.2);
    g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(0.24 / (1 + k * 1.6), at + 0.004); g.gain.exponentialRampToValueAtTime(0.0001, at + 0.28);
    o.connect(g); g.connect(audioCtx.destination); o.start(at); o.stop(at + 0.3);
  });
}
// a tin can on a hard floor: a bright tink, a hollow ring, and metal that keeps ringing
function playCanHit(x, z, k) {
  if (!audioReady()) return;
  const t = audioCtx.currentTime, out = spatialNode(x, z, 0.6 + 2.2 * k);
  const n = audioCtx.createBufferSource(), hp = audioCtx.createBiquadFilter(), ng = audioCtx.createGain();
  n.buffer = noiseBuf; n.loop = true; hp.type = "highpass"; hp.frequency.value = 2400;
  ng.gain.setValueAtTime(0.5, t); ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.03);
  n.connect(hp).connect(ng).connect(out); n.start(t); n.stop(t + 0.05);
  const f1 = 780 + Math.random() * 260;
  [[f1, 0.3, 0.16], [f1 * 2.76, 0.16, 0.08], [f1 * 5.4, 0.07, 0.04]].forEach(([f, peak, dur]) => { // the hollow body rings at inharmonic pitches
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = "triangle"; o.frequency.setValueAtTime(f * 1.04, t); o.frequency.exponentialRampToValueAtTime(f, t + dur);
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(peak, t + 0.002); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(out); o.start(t); o.stop(t + dur + 0.02);
  });
}
// ...then it rattles and rolls to a stop
function playCanRoll(x, z) {
  if (!audioReady()) return;
  [[0.1, 0.5], [0.23, 0.38], [0.4, 0.26], [0.63, 0.16], [0.95, 0.09]].forEach(([off, k]) => afterGameplay(() => playCanHit(x, z, k), off * 1000));
  const t = audioCtx.currentTime, out = spatialNode(x, z, 1.4);
  const n = audioCtx.createBufferSource(), bp = audioCtx.createBiquadFilter(), g = audioCtx.createGain();
  n.buffer = noiseBuf; n.loop = true; bp.type = "bandpass"; bp.frequency.setValueAtTime(700, t + 0.1); bp.frequency.linearRampToValueAtTime(320, t + 1.2); bp.Q.value = 1.2;
  g.gain.setValueAtTime(0.0001, t + 0.1); g.gain.linearRampToValueAtTime(0.1, t + 0.3); g.gain.linearRampToValueAtTime(0.0001, t + 1.3);
  n.connect(bp).connect(g).connect(out); n.start(t + 0.1); n.stop(t + 1.35);
}
function throwCan() {
  if (!(state.cans > 0) || state.hiding || state.reach || state.flags.capturePhase === "bound") return;
  state.cans--;
  const p = yawObject.position, yw = yawObject.rotation.y, pt = camera.rotation.x;
  const dx = -Math.sin(yw) * Math.cos(pt), dz = -Math.cos(yw) * Math.cos(pt), dy = Math.sin(pt);
  const m = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.1, 8), canMat);
  m.position.set(p.x + dx * 0.5, p.y - 0.15, p.z + dz * 0.5); scene.add(m);
  thrown.push({ m, vx: dx * 9, vy: dy * 9 + 1.6, vz: dz * 9, age: 0, landed: false });
  playClick();
}
function updateThrown(dt) {
  for (let i = thrown.length - 1; i >= 0; i--) {
    const t = thrown[i], m = t.m;
    t.age += dt;
    if (t.landed) { if (t.age > 25) { scene.remove(m); thrown.splice(i, 1); } continue; }
    t.vy -= 12 * dt;
    const nx = m.position.x + t.vx * dt, nz = m.position.z + t.vz * dt;
    if (!canStand(nx, m.position.z)) t.vx *= -0.3; else m.position.x = nx;
    if (!canStand(m.position.x, nz)) t.vz *= -0.3; else m.position.z = nz;
    m.position.y += t.vy * dt; m.rotation.x += dt * 14; m.rotation.z += dt * 9;
    if (m.position.y <= 0.05) {
      m.position.y = 0.05; t.hits = (t.hits || 0) + 1;
      const sp = Math.abs(t.vy);
      if (t.hits === 1) state.distract = { x: m.position.x, z: m.position.z, t: 8 };
      if (sp > 2.4 && t.hits < 3) { // it bounces
        t.vy = sp * 0.36; t.vx *= 0.55; t.vz *= 0.55;
        playCanHit(m.position.x, m.position.z, Math.min(1, sp / 9));
      } else {
        t.landed = true; t.age = 0; m.rotation.set(0, 0, Math.PI / 2);
        playCanHit(m.position.x, m.position.z, 0.35);
        playCanRoll(m.position.x, m.position.z);
        state.distract = { x: m.position.x, z: m.position.z, t: 8 };
      }
    }
  }
}
function updateHiding(dt) {
  if(state.phase!=="explore"&&state.phase!=="breaker")return;
  state.hideExitGrace=Math.max(0,(state.hideExitGrace||0)-dt);
  if(state.phase!=="explore")return;
  const hd=state.hiding;if(!hd)return;
  hd.time+=dt; yawObject.rotation.y=hd.yaw;camera.rotation.set(0,0,0);camera.position.y=-.1;
  heldFlashlight.visible=heldAxe.visible=false;state.flashlightOn=false;
  const wasReady = hd.ready;
  const storageCover = hd.id === CAPTIVITY.locker.id;
  if (storageCover) {
    hd.ready = storageExitIsClear();
  } else {
    const actors=[...(state.entity.mode==="active"&&state.entity.level===levelOf(hd.fx)?[state.entity]:[]),...husks.filter(e=>e.mode==="awake"||e.mode==="waking")];
    const near=actors.some(e=>levelOf(e.x)===levelOf(hd.fx)&&Math.hypot(e.x-hd.fx,e.z-hd.fz)<6);
    hd.quiet=near?0:hd.quiet+dt;hd.ready=hd.time>=.8&&hd.quiet>=1.5;
  }
  if (hideStatus) {
    const message = hd.ready ? "Clear \u2014 " : "Hidden \u2014 wait for the footsteps to move away. ";
    hideStatus.style.display = state.settings.showPrompts || storageCover ? "block" : "none";
    hideStatus.textContent = message + "[" + kn("interact") + "] Leave";
    hideStatus.style.color = hd.ready ? "#afc6a1" : "#d1ccb6";
    hideEl.firstChild.style.borderColor = hd.ready ? "#53644c" : "#252a26";
  }
  if(hd.ready&&!wasReady)try{playVoice("exhale",.25,1);}catch(e){}
  hd.sndT-=dt;if(hd.sndT<=0){hd.sndT=3;try{playHideBreath(.1);}catch(e){}}
}

function addActivities() {
  const level=levelOf(yawObject.position.x),art=getHidingArt();
  for(const h of HOTSPOTS.filter(h=>(h.hide||h.storageCover)&&levelOf(h.hidePlan?h.hidePlan.x:h.x)===level)){
    if (h.storageCover) {
      if (!inStorageRoom(yawObject.position.x, yawObject.position.z)) continue;
      addSolid(h.lx, h.ly, 0.8, 0.64);
    } else if (!placeHidingCover(h)) continue;
    const group=new THREE.Group();group.position.set(h.lx,0,h.ly);group.rotation.y=h.yaw+Math.PI;
    const material=h.kind==="wardrobe"?art.wood:h.kind==="cupboard"?art.cupboard:art.metal;
    const box=(x,y,z,w,ht,d,m=material)=>{const mesh=new THREE.Mesh(art.box,m);mesh.position.set(x,y,z);mesh.scale.set(w,ht,d);group.add(mesh);};
    box(-.38,1,-.01,.04,2,.64);box(.38,1,-.01,.04,2,.64);box(0,1,-.31,.76,2,.035);box(0,2,-.01,.8,.045,.64);box(0,.04,-.01,.8,.08,.64);
    box(0,.59,.315,.76,1.1,.035);box(0,1.79,.315,.76,.42,.035);
    box(-.35,1.4,.315,.06,.38,.035);box(.35,1.4,.315,.06,.38,.035);
    if(h.kind==="locker")for(const y of[1.24,1.34,1.46])box(0,y,.315,.64,.018,.04,art.dark);
    else{box(0,.7,.34,.025,1.0,.02,art.dark);box(0,1.8,.34,.025,.36,.02,art.dark);}
    box(.22,1.05,.36,.05,.16,.04,art.handle);
    const label=new THREE.Mesh(art.plane,art.label);label.position.set(0,1.77,.338);label.scale.set(.33,.12,1);group.add(label);
    group.traverse(o=>{o.userData.hidingCover=true;});worldGroup.add(group);
  }
}
function updateInkDrips(dt) {
  if (state.phase !== "explore" || levelOf(yawObject.position.x) === 0 || isOutside()) return;
  dripT -= dt;
  if (dripT > 0) return;
  dripT = 2.5 + Math.random() * 6;
  if (!audioReady()) return;
  const t = audioCtx.currentTime, o = audioCtx.createOscillator(), g = audioCtx.createGain();
  o.type = "sine"; o.frequency.setValueAtTime(900 + Math.random() * 500, t); o.frequency.exponentialRampToValueAtTime(260, t + 0.12);
  g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.09, t + 0.008); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
  o.connect(g).connect(audioCtx.destination); o.start(t); o.stop(t + 0.22);
}
// One existing tall cellar husk teaches three visible, audible ways to make space.
const HUSK_COUNTERPLAY = { windup: 1.0, lunge: 0.32, lungeSpeed: 5.2, light: 1.4, axe: 2.4, recovery: 1.1, memory: 3.0 };
function resetHuskCounterplay(h) {
  h.counterplay = { phase: "idle", timer: 0, cooldown: 1.2, goal: null, memory: 0, attack: null, beamHeld: false, sawPlayer: false, heardNoise: null, heardCan: null, footstep: 0 };
  h.pop = true;
  h.tint = 0x786951; // warm, pale ribs distinguish this one from the dark tall apparitions
  h.mesh.userData.skin.color.set(h.tint);
}
function playHuskCue(h, kind) {
  if (!audioReady()) return;
  const p = yawObject.position, distance = Math.hypot(h.x - p.x, h.z - p.z);
  const volume = Math.max(0, 1 - distance / 12);
  if (!volume) return;
  const profile = {
    windup: [110, 320, 0.75, 0.15], light: [1700, 180, 0.35, 0.12],
    axe: [180, 38, 0.5, 0.19], listen: [230, 170, 0.22, 0.07], step: [70, 35, 0.12, 0.07],
  }[kind];
  if (!profile) return;
  const [from, to, duration, gain] = profile, t = audioCtx.currentTime;
  const o = audioCtx.createOscillator(), g = audioCtx.createGain();
  o.type = kind === "windup" ? "sawtooth" : "triangle";
  o.frequency.setValueAtTime(from, t); o.frequency.exponentialRampToValueAtTime(to, t + duration);
  g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(gain * volume, t + 0.025);
  if (kind === "listen") g.gain.setValueAtTime(gain * volume * 0.15, t + 0.08);
  if (kind === "listen") g.gain.setValueAtTime(gain * volume, t + 0.14);
  g.gain.exponentialRampToValueAtTime(0.0001, t + duration);
  o.connect(g).connect(audioCtx.destination); o.start(t); o.stop(t + duration + 0.02);
  if (kind === "light" || kind === "axe") {
    const n = audioCtx.createBufferSource(), filter = audioCtx.createBiquadFilter(), ng = audioCtx.createGain();
    n.buffer = noiseBuf; n.loop = true;
    filter.type = kind === "light" ? "highpass" : "lowpass"; filter.frequency.value = kind === "light" ? 3400 : 650;
    ng.gain.setValueAtTime(gain * volume, t); ng.gain.exponentialRampToValueAtTime(0.0001, t + duration);
    n.connect(filter).connect(ng).connect(audioCtx.destination); n.start(t); n.stop(t + duration + 0.02);
  }
}
function huskCounterplayPhase(h, phase, seconds) {
  const c = h.counterplay;
  c.phase = phase; c.timer = seconds || 0;
  if (phase !== "windup" && phase !== "lunge") c.attack = null;
  h.path = null; h.repath = 0;
  if (["windup", "light", "axe", "listen"].includes(phase)) playHuskCue(h, phase);
}
function staggerCounterplayHusk(h, dx, dz) {
  h.mode = "awake"; h.y = 0; h.grace = 0; h.mesh.scale.y = 1;
  h.frozen = 0; h.stun = HUSK_COUNTERPLAY.axe;
  huskCounterplayPhase(h, "axe", HUSK_COUNTERPLAY.axe);
  // Small collision-tested steps keep knockback inside the existing map and furniture.
  for (let i = 0; i < 8; i++) entityStep(h, dx * 0.08, dz * 0.08);
}
function huskCounterplayHears(h, x, z, range) {
  return levelOf(h.x) === levelOf(x) && Math.hypot(h.x - x, h.z - z) <= range * (hasLineOfSight(h.x, h.z, x, z) ? 1 : 0.6);
}
function animateHuskCounterplay(h, moving) {
  const c = h.counterplay, u = h.mesh.userData, phase = c.phase;
  animateCreature(u, h.t, moving ? 2.6 : 0, 0.6, phase === "light");
  u.skin.color.set(phase === "light" ? 0x8badd0 : h.tint);
  if (phase === "windup") {
    const k = 1 - c.timer / HUSK_COUNTERPLAY.windup;
    u.body.position.y = -0.35 * k; u.body.rotation.x = -0.3 * k;
    u.limbsT.forEach(l => { l.sh.rotation.x = 0.8 + k * 0.7; l.sh.rotation.z = l.side * (0.4 + k * 0.25); l.el.rotation.x = -2.3; });
  } else if (phase === "lunge") {
    u.body.rotation.x = 0.65; u.limbsT.forEach(l => { l.sh.rotation.x = -1.6; });
  } else if (phase === "axe") {
    u.body.rotation.z = 0.4 * Math.min(1, c.timer / 0.5); u.body.rotation.x = -0.3;
    if (u.head) u.head.rotation.z = -0.65;
    u.limbsT.forEach(l => { l.sh.rotation.z = l.side * 0.9; });
  } else if (phase === "light") {
    u.limbsT.forEach(l => { l.sh.rotation.x = -0.65; l.sh.rotation.z = l.side * 0.06; l.el.rotation.x = -2.6; }); // folded forearms shield its face
  } else if (phase === "listen" || phase === "search") {
    if (u.head) u.head.rotation.y = Math.sin(h.t * 1.8) * 0.8;
  } else if (phase === "recover") u.body.rotation.x = 0.38 * Math.min(1, c.timer / 0.4);
  h.mesh.position.set(h.x, 0, h.z);
}
function servicePatrolActive() {
  return state.flags.powerOn && state.inventory.handle1 && !state.flags.gateOpen && yawObject.position.z < 13;
}
function servicePatrolTarget(h, dt) {
  const patrol = h.servicePatrol || (h.servicePatrol = { index: 0, wait: 0 });
  patrol.wait = Math.max(0, patrol.wait - dt);
  if (patrol.wait > 0) return null;
  const goal = SERVICE_PATROL[patrol.index];
  if (Math.hypot(goal.x - h.x, goal.z - h.z) > 0.4) return goal;
  patrol.index = (patrol.index + 1) % SERVICE_PATROL.length;
  patrol.wait = 1.4;
  h.path = null;
  return null;
}
function updateCounterplayHusk(h, dt) {
  const c = h.counterplay, p = yawObject.position;
  if (state.phase !== "explore" || state.transition || state.activeNpc || state.flags.tut === "open" || state.flags.finale || levelOf(p.x) !== levelOf(h.x)) return;
  const dx = p.x - h.x, dz = p.z - h.z, d = Math.hypot(dx, dz);
  const patrolling = servicePatrolActive();
  const ahead = h.mesh.rotation.y;
  const inView = !patrolling || c.sawPlayer || d < 2.2
    || (d < (state.crouch ? 3.4 : 7) && (Math.sin(ahead) * dx + Math.cos(ahead) * dz) > d * 0.35);
  const seen = !state.hiding && d < 8 && inView && hasLineOfSight(h.x, h.z, p.x, p.z);
  const beam = entityInBeam(h);
  c.cooldown = Math.max(0, c.cooldown - dt);
  if (beam && c.phase !== "light" && c.phase !== "axe") huskCounterplayPhase(h, "light", HUSK_COUNTERPLAY.light);
  c.beamHeld = beam;
  if (c.phase === "light" || c.phase === "axe" || c.phase === "recover") {
    if (!(beam && c.phase === "light")) c.timer -= dt;
    h.frozen = c.phase === "light" ? Math.max(0, c.timer) : 0;
    h.stun = c.phase === "axe" ? Math.max(0, c.timer) : 0;
    if (c.timer <= 0) { h.frozen = h.stun = 0; c.cooldown = 0.6; huskCounterplayPhase(h, "search"); }
    animateHuskCounterplay(h, false);
    return;
  }
  if (c.phase === "lunge") {
    c.timer -= dt;
    const steps = Math.max(1, Math.ceil(HUSK_COUNTERPLAY.lungeSpeed * dt / 0.08));
    for (let i = 0; i < steps; i++) {
      entityStep(h, c.attack.dx * HUSK_COUNTERPLAY.lungeSpeed * dt / steps, c.attack.dz * HUSK_COUNTERPLAY.lungeSpeed * dt / steps);
      if (!state.hiding && Math.hypot(p.x - h.x, p.z - h.z) < 0.6 && hasLineOfSight(h.x, h.z, p.x, p.z)) {
        caughtByEntity("husk", h); break;
      }
    }
    if (c.timer <= 0) huskCounterplayPhase(h, "recover", HUSK_COUNTERPLAY.recovery);
    animateHuskCounterplay(h, true);
    return;
  }
  c.memory = Math.max(0, c.memory - dt);
  if (seen) {
    c.goal = { x: p.x, z: p.z }; c.memory = HUSK_COUNTERPLAY.memory; c.bellGoal = false;
    if (c.phase !== "windup") c.phase = "hunt";
  } else {
    if (c.sawPlayer || c.phase === "windup") huskCounterplayPhase(h, "search");
    const noise = state.hunterNoise, can = state.distract;
    let heard = null;
    if (noise && noise.t > 0 && c.heardNoise !== noise && huskCounterplayHears(h, noise.x, noise.z, noise.range)) { c.heardNoise = noise; heard = noise; }
    else if (can && can.t > 6.5 && c.heardCan !== can && huskCounterplayHears(h, can.x, can.z, 14)) { c.heardCan = can; heard = can; }
    else if (!state.crouch && sprintK > 0.5 && Math.hypot(moveVX, moveVZ) > 0.4 && huskCounterplayHears(h, p.x, p.z, 8)) heard = { x: p.x, z: p.z };
    const bell = state.serviceBell && activeServiceBell();
    const heardBell = !heard && bell && c.heardBell !== bell && huskCounterplayHears(h, SERVICE_BELL.soundX, SERVICE_BELL.soundZ, SERVICE_BELL.range);
    if (heardBell) {
      c.heardBell = bell;
      heard = { x: SERVICE_BELL.soundX, z: SERVICE_BELL.soundZ };
    }
    if (heard) {
      c.goal = { x: heard.x, z: heard.z };
      c.bellGoal = !!heardBell;
      c.memory = heardBell ? 14 : HUSK_COUNTERPLAY.memory;
      c.phase = "search";
      h.path = null;
    }
  }
  if (c.sawPlayer && !seen) playHuskCue(h, "listen");
  c.sawPlayer = seen;
  if (!c.memory && c.goal) { c.goal = null; c.bellGoal = false; huskCounterplayPhase(h, "listen", 1.8); }
  if (c.phase === "windup") {
    c.timer -= dt;
    if (c.timer <= 0) huskCounterplayPhase(h, "lunge", HUSK_COUNTERPLAY.lunge);
    animateHuskCounterplay(h, false);
    return;
  }
  if (seen && d < 2.0 && c.cooldown <= 0) {
    c.attack = { dx: dx / (d || 1), dz: dz / (d || 1) };
    h.mesh.rotation.y = Math.atan2(dx, dz);
    huskCounterplayPhase(h, "windup", HUSK_COUNTERPLAY.windup);
    animateHuskCounterplay(h, false);
    return;
  }
  let moved = false;
  const target = c.goal || (patrolling && c.phase !== "listen" ? servicePatrolTarget(h, dt) : null);
  if (target) {
    h.repath -= dt;
    if (h.repath <= 0 || !h.path) { h.path = entityPath(h.x, h.z, target.x, target.z); h.repath = 0.3; }
    let tx = h.x, tz = h.z;
    if (h.path && h.path.length > 1) { tx = h.path[1][0] + 0.5; tz = h.path[1][1] + 0.5; }
    if (Math.hypot(target.x - h.x, target.z - h.z) < 1.2 && hasLineOfSight(h.x, h.z, target.x, target.z)) { tx = target.x; tz = target.z; }
    const mx = tx - h.x, mz = tz - h.z, md = Math.hypot(mx, mz);
    if (md > 0.15) {
      const speed = seen ? 1.65 : c.goal && c.bellGoal ? 1.5 : 1.0;
      const step = Math.min(speed * dt, md), ox = h.x, oz = h.z;
      entityStep(h, mx / md * step, mz / md * step); moved = Math.hypot(h.x - ox, h.z - oz) > 0.001;
      h.mesh.rotation.y = Math.atan2(mx, mz);
    } else if (!seen && c.goal && Math.hypot(target.x - h.x, target.z - h.z) < 0.4) {
      const listenTime = c.bellGoal ? 4 : 1.8;
      c.goal = null; c.memory = 0; c.bellGoal = false;
      huskCounterplayPhase(h, "listen", listenTime);
    }
  } else if (c.phase === "listen") {
    c.timer -= dt;
    if (c.timer <= 0) c.phase = "idle";
  }
  c.footstep -= dt;
  if (moved && c.footstep <= 0) {
    c.footstep = 0.65;
    if (patrolling || c.bellGoal) playCreatureStep(h.x, h.z);
    else playHuskCue(h, "step");
  }
  animateHuskCounterplay(h, moved);
  if (seen) { entityTension = Math.max(entityTension, 0.65 * (1 - Math.min(1, d / 8))); }
}

function ensureHusks() {
  if (husks.length || typeof CELLAR === "undefined") return;
  let ck = 0;
  CELLAR.husks.forEach((h0, i) => {
    if (i === 1 || i === 5 || i === 8) return; // fewer of them: the cellar is mostly empty
    const h = { ...h0 };
    if (h.kind === "crawl" && ++ck % 3 !== 1) h.kind = "walk"; // only every third one is a crawler; the others stand
    const v = h0.kind === "crawl" && ck % 3 === 1 ? INK_VARIANT : h0.kind === "crawl" ? HUSK_VARIANTS[ck % 3 === 2 ? 2 : 1] : h.kind === "crawl" ? INK_VARIANT : HUSK_VARIANTS[[0, 0, 2, 0, 1, 0, 2, 1, 0, 0, 2][i] || 0]; // tall, short, eyes
    const mesh = makeHuskMesh(v);
    const o = { mesh, v, tint: v.tint, spd: v.spd, x: h.c + 0.5, z: h.r + 0.5, kind: h.kind, hp: v.hp, mode: "dormant", frozen: 0, stun: 0, wake: 0, y: h.kind === "hang" ? 1.4 : 0.12, vy: 0, t: Math.random() * 6, trig: i === 0 ? 3.4 : 2.5, path: null, repath: 0, pop: v.form === "eyes" || Math.random() < 0.5, hx: h.c + 0.5, hz: h.r + 0.5 };
    if (i === 0) resetHuskCounterplay(o);
    mesh.position.set(o.x, o.y, o.z);
    if (h.kind === "crawl") { mesh.scale.y = 0.4; o.puddle = inkPuddle(o.x, o.z, 0.75); scene.add(o.puddle); } // curled up in its puddle
    scene.add(mesh);
    husks.push(o);
  });
}
function clearHusks() {
  husks.forEach((h) => { scene.remove(h.mesh); if (h.stain) scene.remove(h.stain); if (h.puddle) scene.remove(h.puddle); });
  husks = [];
}
function playSplat() {
  if (!audioReady()) return;
  const t = audioCtx.currentTime;
  const n = audioCtx.createBufferSource();
  const lp = audioCtx.createBiquadFilter();
  const ng = audioCtx.createGain();
  n.buffer = noiseBuf; n.loop = true;
  lp.type = "lowpass"; lp.frequency.setValueAtTime(1400, t); lp.frequency.exponentialRampToValueAtTime(200, t + 0.25);
  ng.gain.setValueAtTime(0.5, t); ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
  n.connect(lp).connect(ng).connect(audioCtx.destination);
  n.start(t); n.stop(t + 0.32);
}
function playFreeze() {
  if (!audioReady()) return;
  const t = audioCtx.currentTime;
  const n = audioCtx.createBufferSource();
  const hp = audioCtx.createBiquadFilter();
  const ng = audioCtx.createGain();
  n.buffer = noiseBuf; n.loop = true;
  hp.type = "highpass"; hp.frequency.value = 5200;
  ng.gain.setValueAtTime(0.0001, t); ng.gain.exponentialRampToValueAtTime(0.18, t + 0.04); ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
  n.connect(hp).connect(ng).connect(audioCtx.destination);
  n.start(t); n.stop(t + 0.4);
}
function wakeHusk(h) {
  if (h.mode !== "dormant") return;
  h.mode = "waking";
  markScare();
  joltCamera(0.5);
  h.wake = h.kind === "hang" ? 0.9 : 0.5;
  playGrowl(0.6);
  if (h.kind === "crawl") playSkitter();
}
function spareHandles() {
  return [0, 1, 2].filter((i) => state.inventory["handle" + i]).length - (state.flags.leverFit || []).length;
}
function pullLever(h) {
  if (!state.flags.powerOn) { showMessage("Restore MAIN POWER at the intake before using the service stations."); return; }
  if (state.flags.gateOpen) { showMessage("Pressure is stable. The ARCHIVE gate is open."); return; }
  const fit = state.flags.leverFit || (state.flags.leverFit = []);
  if (!fit.includes(h.lever)) { // the lever is just a bare plate: it needs one of the iron handles hidden around the building
    if (spareHandles() > 0) { fit.push(h.lever); playWoodCrack(); buildWorld(); showMessage("Handle fitted. Pull it to activate this station."); } else showMessage("A handle is missing. Find three: one in the ground hall, two upstairs.");
    return;
  }
  const seq = state.flags.leverSeq || (state.flags.leverSeq = []);
  if (seq.includes(h.lever)) return;
  playWoodCrack();
  emitHunterNoise(h.x, h.y, 10, "lever");
  if (CELLAR.order[seq.length] !== h.lever) {
    playBang(); state.flags.leverSeq = []; state.flags.huskAlarm = true;
    scareBlackout = 1.1; doorShake = 0.5; buildWorld();
    showMessage("Pressure fault. Reset: 1 PUMPS, 2 HEAT RETURN, 3 PURGE.");
    return;
  }
  seq.push(h.lever);
  if (seq.length === CELLAR.order.length) {
    state.flags.gateOpen = true;
    playBang(); playWoodCrack(); doorShake = 0.6;
  }
  buildWorld();
  if (state.flags.gateOpen) showMessage("ARCHIVE open. John's last recording and the B key are inside.");
  else { const next = BASEMENT_ROUTE.steps[seq.length]; showMessage("Station stable. Next: " + next.number + " " + next.name + "."); }
}
function hitHusk() {
  const p = yawObject.position;
  const fx = -Math.sin(yawObject.rotation.y);
  const fz = -Math.cos(yawObject.rotation.y);
  let hit = false;
  husks.forEach((h) => {
    if (h.mode === "dead" || h.mode === "gone" || h.mode === "fading") return;
    const dx = h.x - p.x, dz = h.z - p.z, d = Math.hypot(dx, dz) || 1;
    if (d > 1.9 || (dx * fx + dz * fz) / d < 0.45 || !hasLineOfSight(p.x, p.z, h.x, h.z)) return;
    hit = true;
    if (h.mode === "dormant") { h.mode = "awake"; h.y = 0; h.mesh.scale.y = 1; h.grace = 0.9; }
    h.hp -= h.frozen > 0 ? 2 : 1;
    playSplat();
    if (h.hp <= 0) {
      h.mode = "dead";
      h.mesh.scale.y = 0.22;
      h.mesh.position.set(h.x, 0, h.z);
      const st = new THREE.Mesh(new THREE.CircleGeometry(0.7, 14), new THREE.MeshBasicMaterial({ color: 0x2a0606 }));
      st.rotation.x = -Math.PI / 2;
      st.position.set(h.x, 0.012, h.z);
      scene.add(st);
      h.stain = st;
      state.flags.huskKills = (state.flags.huskKills || 0) + 1;
    } else {
      if (h.counterplay) staggerCounterplayHusk(h, dx / d, dz / d);
      else {
        h.stun = 1.0;
        entityStep(h, (dx / d) * 0.7, (dz / d) * 0.7);
      }
    }
  });
  return hit;
}
// The remaining apparitions pop out, stare, creep closer, and vanish before they arrive.
function vanishHusk(h, fast) {
  if (h.mode === "fading") return;
  h.fadeRate = fast ? 6 : 0.9;
  // it doesn't just pop out: it locks onto you, jerks, stretches thin and tears out of the world
  h.final = h.boss ? "dead" : "gone";
  h.mode = "fading"; h.fadeT = 0;
  h.s0 = { x: h.mesh.scale.x, y: h.mesh.scale.y, z: h.mesh.scale.z };
  h.cool = 35 + Math.random() * 45;
  playVanish(); if (!fast) { playGrowl(0.35); joltCamera(0.3); }
  if (h.puddle) h.puddle.visible = false;
}

// ---- small jumpscares with props: a chair that slides on its own, a lamp that topples and breaks ----
const PROP_SCARES = [
  { id: "chair", at: { x: 14.7, z: 3.7 }, to: { x: 14.15, z: 3.0 }, trigger: { x: 14.5, z: 2.4, r: 1.3 } }, // John's apartment
  { id: "lamp", at: { x: 7.6, z: 3.55 }, trigger: { x: 6.9, z: 2.7, r: 1.2 } },                           // the desk in apartment 2
];
let propObjs = {};
function playShatter() {
  if (!audioReady()) return;
  const t = audioCtx.currentTime, n = audioCtx.createBufferSource(), hp = audioCtx.createBiquadFilter(), g = audioCtx.createGain();
  n.buffer = noiseBuf; hp.type = "highpass"; hp.frequency.value = 3200;
  g.gain.setValueAtTime(0.5, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.55);
  n.connect(hp); hp.connect(g); g.connect(audioCtx.destination); n.start(t); n.stop(t + 0.6);
  for (let k = 0; k < 5; k++) {
    const o = audioCtx.createOscillator(), og = audioCtx.createGain(), at = t + 0.08 + k * 0.07;
    o.frequency.value = 2600 + Math.random() * 3500; og.gain.setValueAtTime(0.0001, at); og.gain.exponentialRampToValueAtTime(0.06, at + 0.005); og.gain.exponentialRampToValueAtTime(0.0001, at + 0.12);
    o.connect(og); og.connect(audioCtx.destination); o.start(at); o.stop(at + 0.14);
  }
}
function addScareProps() {
  propObjs = {};
  const done = state.flags.props || {};
  const wood = new THREE.MeshStandardMaterial({ color: 0x4a3524, roughness: 0.9 });
  const mk = (par, w, h, d, x, y, z, m) => { const o = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m || wood); o.position.set(x, y, z); par.add(o); return o; };
  PROP_SCARES.forEach((def) => {
    if (levelOf(def.at.x) !== levelOf(yawObject.position.x)) return;
    const g = new THREE.Group();
    if (def.id === "chair") {
      mk(g, 0.42, 0.05, 0.42, 0, 0.45, 0); mk(g, 0.42, 0.45, 0.04, 0, 0.7, -0.2);
      [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(([a, b]) => mk(g, 0.04, 0.45, 0.04, a * 0.18, 0.22, b * 0.18));
      const p = done.chair ? def.to : def.at;
      g.position.set(p.x, 0, p.z); g.rotation.y = done.chair ? 1.3 : 0.4;
    } else {
      const brass = new THREE.MeshStandardMaterial({ color: 0x8a7440, roughness: 0.5, metalness: 0.5 });
      const shade = new THREE.MeshStandardMaterial({ color: 0xcfc3a0, roughness: 1, side: THREE.DoubleSide });
      mk(g, 0.16, 0.03, 0.16, 0, 0.015, 0, brass); mk(g, 0.025, 0.3, 0.025, 0, 0.18, 0, brass);
      const sh = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.17, 0.2, 10, 1, true), shade); sh.position.y = 0.4; g.add(sh);
      if (done.lamp) { g.position.set(def.at.x, 0.17, def.at.z - 0.35); g.rotation.x = -Math.PI / 2; }
      else g.position.set(def.at.x, 0.77, def.at.z);
    }
    worldGroup.add(g);
    propObjs[def.id] = { g, def, t: -1 };
  });
}

// ---- more once-only scares: a door that shuts itself, a TV that wakes, a radio, a phone, a bursting tube, running steps ----
const propFired = {};
let tvProp = null;
function playPhoneRing(n) {
  if (!audioReady()) return;
  const t0 = audioCtx.currentTime;
  for (let r = 0; r < n; r++) for (let k = 0; k < 2; k++) {
    const at = t0 + r * 1.5 + k * 0.28, o1 = audioCtx.createOscillator(), o2 = audioCtx.createOscillator(), g = audioCtx.createGain();
    o1.frequency.value = 440; o2.frequency.value = 480;
    g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(0.14, at + 0.01); g.gain.setValueAtTime(0.14, at + 0.2); g.gain.exponentialRampToValueAtTime(0.0001, at + 0.24);
    o1.connect(g); o2.connect(g); g.connect(audioCtx.destination); o1.start(at); o2.start(at); o1.stop(at + 0.26); o2.stop(at + 0.26);
  }
}
function addTV() {
  tvProp = null;
  if (levelOf(yawObject.position.x) !== 0) return;
  const c = document.createElement("canvas"); c.width = 48; c.height = 32;
  const tex = new THREE.CanvasTexture(c); tex.magFilter = THREE.NearestFilter;
  const dark = new THREE.MeshStandardMaterial({ color: 0x0c0d0e, roughness: 0.3 });
  const screen = new THREE.MeshBasicMaterial({ map: tex, color: 0x000000 });
  const stand = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.5, 0.4), new THREE.MeshStandardMaterial({ color: 0x3a2c20, roughness: 0.9 }));
  stand.position.set(15.2, 0.25, 0.72); worldGroup.add(stand);
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.46, 0.34), dark); body.position.set(15.2, 0.75, 0.74); worldGroup.add(body);
  const face = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.36), screen); face.position.set(15.2, 0.75, 0.915); worldGroup.add(face);
  const light = new THREE.PointLight(0x9ab8ff, 0, 5); light.position.set(15.2, 0.9, 1.3); worldGroup.add(light);
  tvProp = { c, tex, screen, light, on: 0 };
}
function runTV() {
  if (!tvProp) return;
  tvProp.on = 6.5; // seconds of static
  playStatic(); afterGameplay(playStatic, 2000); afterGameplay(playStatic, 4000);
  afterGameplay(() => { try { playKnock(); } catch (e) {} }, 6500);
}
function killNearestTube(x, z) {
  let best = null, bd = 4;
  flickerLights.forEach((f) => { const d = Math.hypot(f.light.position.x - x, f.light.position.z - z); if (f.base > 0 && d < bd) { bd = d; best = f; } });
  if (!best) { playShatter(); return; }
  best.base = 0; best.light.intensity = 0; if (best.mat) best.mat.emissiveIntensity = 0;
  playShatter();
}
// the lobby lights gutter and die once you are well down the hall: the way back is dark from here on
function killLobbyLights() {
  const lobby = fluoLights.filter((l) => l.position.z >= 10);
  [0.25, 1, 0.1, 1, 0.4, 0].forEach((v, i) => afterGameplay(() => lobby.forEach((l) => { l.userData.base = (l.userData.orig || (l.userData.orig = l.userData.base || 20)) * v; }), i * 140));
  afterGameplay(() => { state.flags.lobbyDead = true; if (fluoTubeMat) fluoTubeMat.color.set(0x1c1d1c); try { playShatter(); } catch (e) {} }, 6 * 140);
  dir.quiet = Math.max(dir.quiet, 12);
}
// a quiet false alarm: heavy steps close in from somewhere out of sight, then stop. Nothing comes.
function playFakeout() {
  if (!audioReady()) return;
  const p = yawObject.position, px = p.x, pz = p.z, a = Math.random() * Math.PI * 2;
  const step = levelOf(px) < 2 ? playHumanStep : playCreatureStep;
  for (let i = 0; i < 5; i++) afterGameplay(() => {
    if (state.phase === "explore" && !state.hiding) step(px + Math.cos(a) * (9 - i * 1.1), pz + Math.sin(a) * (9 - i * 1.1));
  }, i * 700);
}
const EVENT_SCARES = [
  { id: "doorSlam", test: (p) => afterProp("lamp", 9) && state.doorsOpen.apt2 && inApt2(p.x, p.z), run: () => { state.doorsOpen.apt2 = false; doorFastUntil.apt2 = gameplayMs + 1500; playBang(); markScare(); } },
  { id: "tv", test: (p) => afterProp("chair", 8) && p.x > 13 && p.x < 16 && p.z < 4.4, run: runTV },
  { id: "run", test: (p) => levelOf(p.x) === 0 && Math.hypot(p.x - 9.0, p.z - 5.6) < 1.2, run: () => { for (let i = 0; i < 12; i++) afterGameplay(() => playFootstep(false), i * 150); afterGameplay(() => playKnock(), 1900); } },
  { id: "phone", test: (p) => levelOf(p.x) === 1 && Math.hypot(p.x - 32, p.z - 5.5) < 1.2, run: () => playPhoneRing(4) },
  // hallway: a door you never opened is standing open behind you; later, the lobby lights die as you walk away from them
  { id: "openDoor", test: (p) => state.flags.beenApt2 && levelOf(p.x) === 0 && p.z > 5 && p.z < 9 && p.x > 6 && p.x < 20 && !state.doorsOpen.room5 && Math.hypot(17.5 - p.x, 9.5 - p.z) > 5.5 && (-Math.sin(yawObject.rotation.y) * (17.5 - p.x) - Math.cos(yawObject.rotation.y) * (9.5 - p.z)) < 0, run: () => { state.doorsOpen.room5 = true; } },
  { id: "lobbyDies", test: (p) => levelOf(p.x) === 0 && p.x > 14 && p.z > 5 && p.z < 9.5 && !!state.inventory.flashlight && state.batteryLevel > 15 && !state.hiding && !state.flags.lobbyDead, run: killLobbyLights },
  { id: "tube", test: (p) => levelOf(p.x) === 1 && Math.hypot(p.x - 37.5, p.z - 5.5) < 1.0, run: () => killNearestTube(38.8, 5.5) },
];
function afterProp(id, s) { return state.flags.props && state.flags.props[id] && gameplayMs - (propFired[id] || 0) > s * 1000; }
function updateEvents(dt) {
  if (state.phase !== "explore" || state.transition) return;
  if (tvProp) { // the static on the screen
    if (tvProp.on > 0) {
      tvProp.on -= dt;
      const x = tvProp.c.getContext("2d"), im = x.createImageData(48, 32);
      for (let i = 0; i < im.data.length; i += 4) { const v = Math.random() * 255; im.data[i] = v * 0.85; im.data[i + 1] = v * 0.95; im.data[i + 2] = v; im.data[i + 3] = 255; }
      x.putImageData(im, 0, 0); tvProp.tex.needsUpdate = true;
      tvProp.screen.color.setRGB(1, 1, 1); tvProp.light.intensity = 1.6 * (0.6 + Math.random() * 0.8);
    } else { tvProp.screen.color.setRGB(0, 0, 0); tvProp.light.intensity = 0; }
  }
  if (!state.flags.props) state.flags.props = {};
  if (sinceScare() < 10) return; // never stack scares: let the quiet breathe first
  const p = yawObject.position;
  if (inApt2(p.x, p.z)) state.flags.beenApt2 = true;
  for (const ev of EVENT_SCARES) {
    if (state.flags.props[ev.id] || !ev.test(p)) continue;
    state.flags.props[ev.id] = true; propFired[ev.id] = gameplayMs;
    ev.run();
    break;
  }
}
function updateProps(dt) {
  if (state.phase !== "explore") return;
  if (!state.flags.props) state.flags.props = {};
  const p = yawObject.position;
  PROP_SCARES.forEach((def) => {
    const o = propObjs[def.id];
    if (!o) return;
    if (o.t < 0 && !state.flags.props[def.id] && Math.hypot(p.x - def.trigger.x, p.z - def.trigger.z) < def.trigger.r) {
      state.flags.props[def.id] = true; propFired[def.id] = gameplayMs; o.t = 0; o.hit = false;
      if (def.id === "chair") playScrape();
    }
    if (o.t < 0 || o.t >= 99) return;
    o.t += dt;
    if (def.id === "chair") {
      const k = Math.min(1, o.t / 0.55), e = 1 - (1 - k) * (1 - k);
      o.g.position.set(def.at.x + (def.to.x - def.at.x) * e, 0, def.at.z + (def.to.z - def.at.z) * e);
      o.g.rotation.y = 0.4 + 0.9 * e;
      if (k >= 1) { playKnock(); joltCamera(0.5); markScare(); o.t = 99; }
    } else {
      const t = o.t;
      if (t < 0.3) o.g.rotation.x = -0.9 * (t / 0.3) * (t / 0.3); // it tips...
      else {
        const f = t - 0.3, y = 0.77 - 0.5 * 9.8 * f * f;           // ...and falls off the desk
        o.g.rotation.x = -0.9 - Math.min(1, f / 0.5) * 0.67;
        o.g.position.set(def.at.x, Math.max(0.17, y), def.at.z - 0.35 * Math.min(1, f / 0.5));
        if (y <= 0.17 && !o.hit) {
          o.hit = true; playShatter(); joltCamera(0.9); markScare();
          const m = new THREE.MeshStandardMaterial({ color: 0xdfe8ea, roughness: 0.3 });
          for (let k = 0; k < 6; k++) { const s = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.004, 0.02), m); s.position.set(def.at.x + (Math.random() - 0.5) * 0.5, 0.01, def.at.z - 0.35 + (Math.random() - 0.5) * 0.5); s.rotation.y = Math.random() * 6; worldGroup.add(s); }
          o.t = 99;
        }
      }
    }
  });
}
function updateFading(h, dt, dx, dz) {
  const m = h.mesh, ud = m.userData;
  h.fadeT += dt;
  const f = Math.min(1, h.fadeT * (h.fadeRate || 0.9));
  m.rotation.y += (Math.atan2(dx, dz) - m.rotation.y) * Math.min(1, dt * 14); // snaps to face you
  const j = 0.05 * Math.sin(f * Math.PI);
  m.position.x = h.x + (Math.random() - 0.5) * j * 2; m.position.z = h.z + (Math.random() - 0.5) * j * 2;
  m.scale.set(h.s0.x * (1 - 0.92 * f * f), h.s0.y * (1 + 1.3 * f * f), h.s0.z * (1 - 0.92 * f * f));
  m.position.y = (h.kind === "hang" ? h.y : 0) + (Math.random() - 0.5) * 0.04 * f;
  if (ud.skin) ud.skin.color.setRGB(1 - f * 0.9, 1 - f * 0.95, 1 - f * 0.95).multiplyScalar(0.9);
  m.visible = f < 0.25 || Math.random() > f * 0.85; // stutters out like a dying tube
  if (f >= 1) {
    m.visible = false; m.scale.set(h.s0.x, h.s0.y, h.s0.z);
    if (ud.skin) ud.skin.color.set(h.tint);
    h.mode = h.final;
  }
}
function resetHusk(h) {
  h.servicePatrol = null;
  h.hidePass = null;
  h.mode = "dormant"; h.mesh.visible = true;
  h.x = h.hx; h.z = h.hz; h.y = h.kind === "hang" ? 1.4 : 0.12;
  h.mesh.position.set(h.x, h.y, h.z); h.mesh.scale.set(1, h.kind === "crawl" ? 0.4 : 1, 1); h.mesh.rotation.set(0, 0, 0);
  h.fleeing = false; h.fleeT = 0; h.lit = 0; h.hold = 0; h.haunt = 0; h.hp = h.v ? h.v.hp : 2; h.stun = 0; h.frozen = 0;
  h.pop = h.v.form === "eyes" || Math.random() < 0.5;
  if (h.counterplay) resetHuskCounterplay(h);
  if (h.puddle) h.puddle.visible = true;
}
const phantom = { cd: 14 };
let hbT = 0;
function updatePhantom(dt) {
  phantom.cd -= dt;
  if (phantom.cd > 0 || !audioReady()) return;
  phantom.cd = 16 + Math.random() * 22;
  const r = Math.random();
  if (r < 0.4) { // footsteps that come closer, then stop dead
    const n = 5 + Math.floor(Math.random() * 5);
    for (let i = 0; i < n; i++) afterGameplay(() => { if (levelOf(yawObject.position.x) === 2) playFootstep(i < n - 3); }, i * (520 - i * 25));
  } else if (r < 0.6) playScrape();
  else if (r < 0.8) playMoan();
  else { playWhisper(0.5); afterGameplay(() => playSkitter(), 900 + Math.random() * 1200); }
}
function updateHusks(dt) {
  if (state.phase !== "explore" || state.flags.tut === "open" || state.flags.finale) return;
  const p = yawObject.position;
  if (levelOf(p.x) !== 2) return;
  ensureHusks();
  updatePhantom(dt);
  let near = 0;
  const awakeN = husks.filter((x) => x.mode === "awake" || x.mode === "waking").length;
  husks.forEach((h) => {
    const m = h.mesh;
    const ud = m.userData;
    h.t += dt;
    if (h.mode === "fading") { updateFading(h, dt, p.x - h.x, p.z - h.z); return; }
    if (!state.hiding && h.v && h.v.form === "eyes" && (h.mode === "dormant" || h.mode === "awake")) { // look straight at it and it is gone
      const ex = h.x - p.x, ez = h.z - p.z, ed = Math.hypot(ex, ez) || 1, yw = yawObject.rotation.y;
      if ((-Math.sin(yw) * ex - Math.cos(yw) * ez) / ed > 0.93 && ed < 16 && hasLineOfSight(p.x, p.z, h.x, h.z)) {
        h.lookT = (h.lookT || 0) + dt;
        if (h.lookT > 0.1) { h.lookT = 0; vanishHusk(h, true); return; }
      } else h.lookT = 0;
    }
    if (h.mode === "gone") { h.cool -= dt; if (h.cool <= 0 && Math.hypot(p.x - h.hx, p.z - h.hz) > 8) resetHusk(h); return; }
    const dx = p.x - h.x, dz = p.z - h.z, d = Math.hypot(dx, dz);
    if (h.mode === "dead") return;
    if (h.mode === "dormant") {
      if (state.hiding) return;
      if (h.counterplay && servicePatrolActive() && d < 12) {
        h.mode = "waking";
        h.wake = 0.9;
        playCreatureStep(h.x, h.z);
        return;
      }
      if (h.kind === "hang") { m.position.y = h.y + Math.sin(h.t * 1.3) * 0.03; m.rotation.z = Math.sin(h.t * 0.9) * 0.05; }
      else m.position.y = 0.12 + Math.sin(h.t * 1.6) * 0.01; // breathing
      if (h.pop && awakeN < 2 && (state.flags.huskAlarm || (d < h.trig * noiseMul() && hasLineOfSight(p.x, p.z, h.x, h.z))) && sinceScare() > 6) wakeHusk(h);
      return;
    }
    if (h.mode === "waking") {
      h.wake -= dt;
      if (h.kind === "hang") { h.vy -= 14 * dt; h.y = Math.max(0, h.y + h.vy * dt); m.position.y = h.y; }
      else m.scale.y += (1 - m.scale.y) * Math.min(1, dt * 12);
      m.rotation.y = Math.atan2(dx, dz);
      if (h.wake <= 0) { h.mode = "awake"; m.scale.y = 1; m.position.y = 0; h.y = 0; h.grace = 0.9; }
      return;
    }
    if (movePastHiding(h, dt, false)) { animateCreature(ud, h.t, 1.8, 0.2, false); m.position.set(h.x, 0, h.z); m.rotation.y = h.facing || 0; return; }
    if (h.counterplay) { updateCounterplayHusk(h, dt); return; }
    // awake
    const los = d < 9 && hasLineOfSight(p.x, p.z, h.x, h.z);
    if (h.fleeing) {
      // held in the light long enough: it stiffens, turns its head away too far, then bolts on all fours
      h.fleeT += dt;
      const away = Math.atan2(-dx, -dz);
      if (h.fleeT < 1.1) {
        let da = away - m.rotation.y; da = Math.atan2(Math.sin(da), Math.cos(da));
        m.rotation.y += da * Math.min(1, dt * 2.2) + (Math.random() - 0.5) * 0.05;
        m.position.x = h.x + (Math.random() - 0.5) * 0.015; m.position.z = h.z + (Math.random() - 0.5) * 0.015;
        animateCreature(ud, h.t, 0, 0.7, true);
        return;
      }
      const sp = 4.6 * dt;
      const wob = Math.sin(h.t * 17) * 0.6;
      const ang = away + wob * 0.35;
      entityStep(h, Math.sin(ang) * sp, Math.cos(ang) * sp);
      m.rotation.y = away + Math.sin(h.t * 9) * 0.25;
      animateCreature(ud, h.t, 6, 0.7, false);
      m.position.x = h.x; m.position.z = h.z;
      if (h.fleeT > 5.5 || d > 15) vanishHusk(h);
      return;
    }
    if (entityInBeam(h)) {
      if (h.frozen <= 0) playFreeze();
      h.frozen = 2.6;
      h.lit = (h.lit || 0) + dt;
      if (h.lit >= 0.5) { vanishHusk(h); return; } // caught in the light: it flickers and is simply gone
    } else h.lit = Math.max(0, (h.lit || 0) - dt * 0.4);
    h.frozen = Math.max(0, h.frozen - dt);
    h.stun = Math.max(0, h.stun - dt);
    const frozen = h.frozen > 0;
    ud.skin.color.set(frozen ? 0x6f93bd : h.tint);
    if (!frozen && h.stun <= 0) {
      h.grace = Math.max(0, (h.grace || 0) - dt);
      const stopD = h.boss ? 3.2 : 4.2;
      h.haunt = (h.haunt || 0) + dt;
      if (d < stopD + 0.3) h.hold = (h.hold || 0) + dt;
      if (h.hold > (h.boss ? 6 : 3 + (h.t % 2)) || h.haunt > (h.boss ? 16 : 10)) { vanishHusk(h); return; }
      const speed = (d > stopD ? 2.1 : 0) * h.spd * (1 - h.grace / 0.9); // creeps closer, never arrives
      h.repath -= dt;
      if (h.repath <= 0 || !h.path) { h.path = entityPath(h.x, h.z, p.x, p.z); h.repath = 0.25; }
      let tx = p.x, tz = p.z;
      if (h.path && h.path.length > 1) {
        const nx = h.path[1];
        tx = nx[0] + 0.5; tz = nx[1] + 0.5;
        if (h.path.length === 2 && d < 1.2 && hasLineOfSight(h.x, h.z, p.x, p.z)) { tx = p.x; tz = p.z; }
      } else if (!h.path) { tx = h.x; tz = h.z; }
      const mx = tx - h.x, mz = tz - h.z, md = Math.hypot(mx, mz);
      if (md > 0.02) {
        const s = Math.min(speed * dt, md);
        entityStep(h, (mx / md) * s, (mz / md) * s);
        m.rotation.y = Math.atan2(mx, mz);
      }
      animateCreature(ud, h.t, 2.6, 0.7, false);
      if (ud.arms) animateGrinner(ud, h.t);
      if (los) near = Math.max(near, 1 - Math.min(1, d / 7));
      if (d <= stopD) m.rotation.y = Math.atan2(dx, dz);
    } else if (frozen) {
      m.position.x = h.x + (Math.random() - 0.5) * 0.02; // shivering in the light
      m.position.z = h.z + (Math.random() - 0.5) * 0.02;
      animateCreature(ud, h.t, 0, 0.7, true);
      return;
    }
    m.position.x = h.x; m.position.z = h.z;
  });
  if (near > 0) {
    hbT -= dt;
    if (near > 0.12 && hbT <= 0) { playHeartbeat(near * 0.8); hbT = 1.25 - near * 0.7; }
    entityTension = Math.max(entityTension, near * 0.5);
    const v = document.getElementById("fear-vignette");
    setFear(Math.max(parseFloat(v.style.opacity) || 0, near * 0.35));
  }
}

// ---- main loop -----------------------------------------------------------------

const clock = new THREE.Clock();

function gameLoop() {
  const dt = Math.min(0.1, clock.getDelta());
  const wasActive = canAdvanceWorld();
  pollGamepad(wasActive ? dt : 0);
  syncGameAudio();
  if (wasActive && canAdvanceWorld()) advanceGameplayClock(dt);
  if (!wasActive || !canAdvanceWorld()) {
    if (state.phase === "caught" && caughtAnim && !caughtAnim.shown) {
      updateCaughtAnim(dt);
      applyTension(0);
      syncAmbient();
      renderGameFrame(0);
    } else if (frameNeedsRender && !document.getElementById("screen-explore").classList.contains("hidden")) {
      renderGameFrame(0);
    }
    return;
  }
  tryMovePlayer(dt);
  checkJohnRoom();
  updateStory(dt);
  updateServiceBell(dt);
  updateIntercom(dt);
  updateTenant(dt);
  updateUpstairsTv(dt);
  updateEntity(dt);
  updateStoragePatrol(dt);
  updateOptionalSupplies(dt);
  updateHusks(dt);
  updateDirector(dt);
  updateWatchers(dt);
  updateEyes(dt);
  updateHiding(dt);
  updateBars(dt);
  updateInkDrips(dt);
  updateFinale(dt);
  updateBreaker(dt);
  updateScares(dt);
  updateFlies(dt);
  updateEntryLook(dt);
  updateOpenAnims(dt);
  updateDoorAnims(dt);
  updateDust(dt);
  updateMusic(dt);
  doorShake = Math.max(0, doorShake - dt);
  if (doorShake > 0) camera.rotation.z += Math.sin(gameplayMs / 18) * 0.012 * (doorShake / 0.4);
  updateJolt(dt);
  updateFlashSway(dt);
  updateReach(dt);
  updateProps(dt);
  updateEvents(dt);
  updateThrown(dt);
  applyTension(entityTension);
  updateDoorAnimation(dt);
  animateThresholds(dt);
  updateFluorescents(dt);
  updateF2Lights(dt);
  syncAmbient();
  updateDeskLampFlicker(dt);
  updateStaffSign(dt);
  updateElevator(dt);
  updatePlayerHeight(dt);
  updateElevatorLight(dt);
  updateBrokenLamp(dt);
  updateFlashlight(dt);
  updateHeldFlashlight(dt);

  const outside = isOutside();
  scene.fog.far = currentLightRange(); // indoor range; the street range is baked into the fog shader
  const bgColor = outside ? 0x141a2e : 0x0b0a0d;
  scene.background.set(bgColor);
  scene.fog.color.set(bgColor);
  const ambientTarget = Math.max(0, (outside ? 0.22 : 0.03) + 0.05 * (state.settings.brightness - 1)); // night glow out on the street; indoors only real lights and the beam show anything
  ambientLight.intensity += (ambientTarget - ambientLight.intensity) * Math.min(1, dt * 4); // no sudden jump at the door

  updateInteractPrompt();
  renderGameFrame(dt);
  if (gameplayMs >= nextAutosave && runCanBeSaved()) saveRun();
}

function renderGameFrame(dt) {
  frameNeedsRender = false;
  if (postFX) {
    try {
      postFX.render(dt);
    } catch (e) {
      console.warn("post-processing failed, falling back", e);
      postFX = null;
      renderer.setRenderTarget(null);
      renderer.render(scene, camera);
    }
  } else renderer.render(scene, camera);
}

// ---- boot --------------------------------------------------------------------

loadRunSave();
showScreen("screen-title");
const titleLoadStatus = document.getElementById("title-load-status");
if (titleLoadStatus) titleLoadStatus.dataset.ready = "true";
