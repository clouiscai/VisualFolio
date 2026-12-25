import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { fieldNoteCategories, fieldNotes } from "./src/data/fieldNotes.js";

const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const revealObserver = new IntersectionObserver(
  (entries) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) {
        entry.target.classList.add("in-view");
        revealObserver.unobserve(entry.target);
      }
    });
  },
  { threshold: 0.16 }
);

document.querySelectorAll(".reveal").forEach((element) => revealObserver.observe(element));

function createSpacefield() {
  const canvas = document.getElementById("spacefield");
  if (!canvas) return;

  const coarse = window.matchMedia("(pointer: coarse)").matches;
  const lowPower = coarse || window.innerWidth < 760;

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: !lowPower,
      powerPreference: "high-performance",
    });
  } catch (e) {
    return; // No WebGL — leave the CSS page gradient as the background.
  }
  // Thin lines and stars look the same at 1.5x; 2x would double the pixels for nothing.
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, lowPower ? 1.25 : 1.5));
  renderer.setClearColor(0x000000, 0);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(46, 1, 0.1, 4000);

  // Muted palette mirroring styles.css custom properties.
  const COL = {
    white: new THREE.Color("#eef2f8"),
    pink: new THREE.Color("#f4b6c2"),
    rose: new THREE.Color("#f8cad4"),
    lavender: new THREE.Color("#d8b4f8"),
    gray: new THREE.Color("#94a3b8"),
  };

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  // ── Far background starfield (always present, gives depth) ────────────────
  // Round soft points with a skewed size distribution (mostly faint pinpricks,
  // a few brighter stars with a soft halo) and a slow per-star twinkle.
  const starUniforms = { uTime: { value: 0 }, uPR: { value: 1 } };
  function makeStarfield() {
    const count = lowPower ? 700 : 1400;
    const pos = new Float32Array(count * 3);
    const col = new Float32Array(count * 3);
    const size = new Float32Array(count);
    const phase = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const u = Math.random() * 2 - 1;
      const th = Math.random() * Math.PI * 2;
      const r = Math.sqrt(1 - u * u);
      const rad = 900 + Math.random() * 1400;
      pos[i * 3] = r * Math.cos(th) * rad;
      pos[i * 3 + 1] = u * rad;
      pos[i * 3 + 2] = r * Math.sin(th) * rad;
      const tint = Math.random();
      const c = COL.white.clone().lerp(tint < 0.5 ? COL.lavender : COL.rose, Math.random() * 0.45);
      const bright = Math.random() < 0.02;
      const b = bright ? 0.9 + Math.random() * 0.1 : 0.5 + Math.random() * 0.45;
      col[i * 3] = c.r * b;
      col[i * 3 + 1] = c.g * b;
      col[i * 3 + 2] = c.b * b;
      size[i] = bright ? 5 + Math.random() * 2 : 1.9 + Math.pow(Math.random(), 2.5) * 2.4;
      phase[i] = Math.random() * Math.PI * 2;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    g.setAttribute("aColor", new THREE.BufferAttribute(col, 3));
    g.setAttribute("aSize", new THREE.BufferAttribute(size, 1));
    g.setAttribute("aPhase", new THREE.BufferAttribute(phase, 1));
    const m = new THREE.ShaderMaterial({
      uniforms: starUniforms,
      vertexShader: `
        attribute vec3 aColor;
        attribute float aSize;
        attribute float aPhase;
        uniform float uTime;
        uniform float uPR;
        varying vec3 vColor;
        varying float vTwinkle;
        void main() {
          vColor = aColor;
          vTwinkle = 0.85 + 0.15 * sin(uTime * (0.6 + fract(aPhase) * 0.9) + aPhase * 7.0);
          gl_PointSize = aSize * uPR;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        varying vec3 vColor;
        varying float vTwinkle;
        void main() {
          float d = length(gl_PointCoord - 0.5) * 2.0;
          float core = 1.0 - smoothstep(0.15, 0.5, d);
          float halo = (1.0 - smoothstep(0.0, 1.0, d)) * 0.3;
          float a = min(core + halo, 1.0) * vTwinkle;
          if (a < 0.01) discard;
          gl_FragColor = vec4(vColor, a);
        }`,
      transparent: true,
      depthWrite: false,
    });
    return new THREE.Points(g, m);
  }

  // ── Outlined Earth ───────────────────────────────────────────────────────
  // Land comes from Natural Earth's 1:50m land polygons (world-atlas, loaded on
  // demand): their outlines become coastline lines, and the same polygons are
  // painted into a land/water texture so land reads lighter than the ocean. A
  // faint 15° graticule sits on top. The sun lights one hemisphere and everything
  // dims across the terminator (the sun is placed relative to the satellite, see
  // place()). Fill and lines share one exact sphere, so they stay together at any altitude. North is +y and
  // the map's east runs toward +z, so spinning about +y turns Earth eastward.
  const EARTH_R = 11;
  const SUN_DIR = new THREE.Vector3(-0.35, 0.3, 0.88).normalize();

  // These shaders write colour straight to the screen, but THREE.Color("#hex") converts to
  // linear light (much darker). This keeps a hex value exactly as it should appear.
  const screenColor = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    return new THREE.Color().setRGB((n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, THREE.LinearSRGBColorSpace);
  };

  // lat/lon (radians) → point on a sphere of radius r in Earth's own frame.
  const surfacePoint = (lat, lon, r, out) => {
    const ring = Math.cos(lat);
    out.push(-ring * Math.cos(lon) * r, Math.sin(lat) * r, ring * Math.sin(lon) * r);
  };

  const LINE_VERT = `
    uniform vec3 uSun;
    varying float vLit;
    varying float vFacing;
    void main() {
      vec4 wp = modelMatrix * vec4(position, 1.0);
      vec3 n = normalize(wp.xyz);
      vLit = dot(n, uSun);
      vec4 mv = viewMatrix * wp;
      vFacing = dot(normalize(mat3(viewMatrix) * n), normalize(-mv.xyz));
      gl_Position = projectionMatrix * mv;
    }`;

  const LINE_FRAG = `
    uniform vec3 uColor;
    uniform float uOpacity;
    varying float vLit;
    varying float vFacing;
    void main() {
      if (vFacing <= 0.0) discard;
      float day = smoothstep(-0.18, 0.28, vLit);
      float limb = smoothstep(0.0, 0.4, vFacing);
      gl_FragColor = vec4(uColor, uOpacity * mix(0.38, 1.0, day) * mix(0.18, 1.0, limb));
    }`;

  function lineMaterial(color, opacity) {
    return new THREE.ShaderMaterial({
      uniforms: { uSun: { value: SUN_DIR }, uColor: { value: color }, uOpacity: { value: opacity } },
      vertexShader: LINE_VERT,
      fragmentShader: LINE_FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: false, // vFacing already hides the far side, exactly at the horizon
    });
  }

  // Natural Earth cuts polygons at the antimeridian and the south pole; those edges aren't coast.
  const isCutEdge = (a, b) =>
    (Math.abs(a[0]) > 179.999 && Math.abs(b[0]) > 179.999) || (a[1] < -89.999 && b[1] < -89.999);

  async function loadLand() {
    const [{ default: topology }, { feature, mesh }] = await Promise.all([
      import("world-atlas/land-50m.json"),
      import("topojson-client"),
    ]);
    return {
      polygons: feature(topology, topology.objects.land),
      coast: mesh(topology, topology.objects.land),
    };
  }

  // Paint the land polygons into an equirectangular mask (white = land).
  function landTexture(polygons) {
    const w = lowPower ? 4096 : Math.min(8192, renderer.capabilities.maxTextureSize);
    const h = w / 2;
    const cv = document.createElement("canvas");
    cv.width = w;
    cv.height = h;
    const ctx = cv.getContext("2d");
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = "#fff";
    ctx.beginPath();
    for (const f of polygons.features) {
      const polys = f.geometry.type === "Polygon" ? [f.geometry.coordinates] : f.geometry.coordinates;
      for (const rings of polys) {
        for (const ring of rings) {
          ring.forEach(([lon, lat], k) => {
            const x = ((lon + 180) / 360) * w;
            const y = ((90 - lat) / 180) * h;
            if (k === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          });
          ctx.closePath();
        }
      }
    }
    ctx.fill("evenodd");
    const tex = new THREE.CanvasTexture(cv);
    tex.format = THREE.RedFormat; // one channel is enough, at a quarter of the memory
    tex.onUpdate = () => { cv.width = cv.height = 0; tex.onUpdate = null; }; // on the GPU now
    // No mipmaps: the longitude seam in the shader would otherwise show as a line.
    tex.generateMipmaps = false;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    return tex;
  }

  function makeEarth() {
    const group = new THREE.Group();

    // Invisible occluder: writes depth only, so stars behind Earth stay hidden.
    const occluder = new THREE.Mesh(
      // Full size, or the atmosphere shows as a band inside the limb.
      new THREE.SphereGeometry(EARTH_R, 256, 128),
      new THREE.MeshBasicMaterial({ colorWrite: false })
    );
    group.add(occluder);

    // Surface: ocean deep navy, land a lighter muted plum, both lifted on the day side,
    // with a pink rim at the limb. Land/water comes from a texture filled in once data loads.
    // The mesh is only a shell to draw on: each pixel finds where its view ray meets the true
    // sphere of radius EARTH_R, the same surface the lines sit on. Otherwise the fill and the
    // outlines are at different heights and slide apart when seen from a low orbit.
    const landUniform = { value: null };
    const body = new THREE.Mesh(
      new THREE.SphereGeometry(EARTH_R * 1.01, 96, 64),
      new THREE.ShaderMaterial({
        uniforms: {
          uSun: { value: SUN_DIR },
          uNight: { value: screenColor("#070b16") },
          uDay: { value: screenColor("#0f1a32") },
          uLandNight: { value: screenColor("#1b1826") },
          uLandDay: { value: screenColor("#4a3f58") },
          uRim: { value: COL.pink.clone().lerp(COL.white, 0.2) },
          uLand: landUniform,
          uHasLand: { value: 0 },
          uRadius: { value: EARTH_R },
        },
        // Everything is handed over in Earth's own frame (the transpose undoes its rotation).
        vertexShader: `
          uniform vec3 uSun;
          varying vec3 vPos;
          varying vec3 vCam;
          varying vec3 vSun;
          void main() {
            mat3 toEarth = transpose(mat3(modelMatrix));
            vPos = position;
            vCam = toEarth * cameraPosition;
            vSun = toEarth * uSun;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }`,
        fragmentShader: `
          uniform vec3 uNight;
          uniform vec3 uDay;
          uniform vec3 uLandNight;
          uniform vec3 uLandDay;
          uniform vec3 uRim;
          uniform sampler2D uLand;
          uniform float uHasLand;
          uniform float uRadius;
          varying vec3 vPos;
          varying vec3 vCam;
          varying vec3 vSun;
          void main() {
            vec3 ray = normalize(vPos - vCam);
            float b = dot(vCam, ray);
            vec3 nearest = vCam - b * ray;
            float h = uRadius * uRadius - dot(nearest, nearest);
            float edge = smoothstep(0.0, max(fwidth(h), 1e-5), h); // soft limb, one pixel wide
            if (edge <= 0.0) discard;
            vec3 n = normalize(vCam + (-b - sqrt(max(h, 0.0))) * ray);

            // Same lat/lon convention as surfacePoint(): lon = atan(z, -x).
            float lat = asin(clamp(n.y, -1.0, 1.0));
            float lon = atan(n.z, -n.x);
            vec2 uv = vec2((lon + 3.14159265) / 6.28318531, 0.5 + lat / 3.14159265);
            // Cut the mask at its halfway value, which is where the coastline runs, so the
            // fill ends on the outline instead of fading across a whole (5-10 km) texel.
            float mask = texture2D(uLand, uv).r;
            float soft = clamp(fwidth(mask), 0.02, 0.5);
            float land = uHasLand * smoothstep(0.5 - soft, 0.5 + soft, mask);

            float day = smoothstep(-0.18, 0.4, dot(n, vSun));
            vec3 col = mix(mix(uNight, uDay, day), mix(uLandNight, uLandDay, day), land);
            float rim = pow(1.0 - clamp(dot(n, -ray), 0.0, 1.0), 3.0);
            col = mix(col, uRim * 0.5, rim * mix(0.25, 1.0, day));
            gl_FragColor = vec4(col, 0.94 * edge);
          }`,
        transparent: true,
        depthWrite: false,
      })
    );
    body.renderOrder = 1;

    // Atmosphere: a back-faced shell glowing at the limb, brighter on the sunlit side.
    const atmosphere = new THREE.Mesh(
      new THREE.SphereGeometry(EARTH_R * 1.045, 96, 64),
      new THREE.ShaderMaterial({
        uniforms: { uSun: { value: SUN_DIR }, uColor: { value: COL.pink.clone().lerp(COL.white, 0.35) } },
        vertexShader: `
          varying vec3 vN;
          varying vec3 vV;
          varying vec3 vWorldN;
          void main() {
            vec4 wp = modelMatrix * vec4(position, 1.0);
            vWorldN = normalize(wp.xyz);
            vec4 mv = viewMatrix * wp;
            vN = normalize(mat3(viewMatrix) * vWorldN);
            vV = normalize(-mv.xyz);
            gl_Position = projectionMatrix * mv;
          }`,
        fragmentShader: `
          uniform vec3 uSun;
          uniform vec3 uColor;
          varying vec3 vN;
          varying vec3 vV;
          varying vec3 vWorldN;
          void main() {
            float g = smoothstep(0.0, 0.32, abs(dot(vN, vV)));
            float day = smoothstep(-0.3, 0.5, dot(vWorldN, uSun));
            gl_FragColor = vec4(uColor, pow(g, 2.0) * mix(0.05, 0.2, day));
          }`,
        side: THREE.BackSide,
        transparent: true,
        depthWrite: false,
      })
    );
    atmosphere.renderOrder = 2;
    group.add(atmosphere);

    // Everything fixed to the ground rotates with `spin`.
    const spin = new THREE.Group();
    group.add(spin);
    spin.add(body);

    // Graticule every 15°, built from short arcs so it hugs the sphere.
    const grid = [];
    const step = Math.PI / 90;
    for (let latDeg = -75; latDeg <= 75; latDeg += 15) {
      const lat = (latDeg * Math.PI) / 180;
      for (let lon = -Math.PI; lon < Math.PI; lon += step) {
        surfacePoint(lat, lon, EARTH_R, grid);
        surfacePoint(lat, lon + step, EARTH_R, grid);
      }
    }
    for (let lonDeg = -180; lonDeg < 180; lonDeg += 15) {
      const lon = (lonDeg * Math.PI) / 180;
      for (let lat = -Math.PI / 2; lat < Math.PI / 2 - 1e-6; lat += step) {
        surfacePoint(lat, lon, EARTH_R, grid);
        surfacePoint(lat + step, lon, EARTH_R, grid);
      }
    }
    const gridGeo = new THREE.BufferGeometry();
    gridGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(grid), 3));
    // Lines draw after the translucent ocean, or the ocean would veil them.
    const gridLines = new THREE.LineSegments(gridGeo, lineMaterial(COL.gray.clone(), 0.09));
    gridLines.renderOrder = 3;
    spin.add(gridLines);

    const earthObj = { group, spin, onReady: null };

    // Coastlines and the land fill arrive together once the data chunk loads.
    loadLand()
      .then(({ polygons, coast }) => {
        landUniform.value = landTexture(polygons);
        body.material.uniforms.uHasLand.value = 1;

        const pos = [];
        const d2r = Math.PI / 180;
        for (const line of coast.coordinates) {
          for (let k = 1; k < line.length; k++) {
            const a = line[k - 1];
            const b = line[k];
            if (isCutEdge(a, b)) continue;
            surfacePoint(a[1] * d2r, a[0] * d2r, EARTH_R, pos);
            surfacePoint(b[1] * d2r, b[0] * d2r, EARTH_R, pos);
          }
        }
        const g = new THREE.BufferGeometry();
        g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(pos), 3));
        const coastLines = new THREE.LineSegments(g, lineMaterial(COL.rose.clone().lerp(COL.white, 0.45), 0.75));
        coastLines.renderOrder = 4;
        spin.add(coastLines);
        earthObj.onReady?.();
      })
      .catch((error) => console.warn("Unable to load land outlines:", error));

    return earthObj;
  }

  // ── Build the world ──────────────────────────────────────────────────────
  // The camera is a satellite riding an orbit around Earth while Earth turns beneath
  // it, both sped up by WARP. Orbit maths happen in Earth's equatorial frame (axis +y);
  // the whole Earth + orbit system is then tilted 23.44° so the axis leans on screen
  // like the real one, and the camera keeps the scene's +y as "up". The same orbit
  // feeds the top-bar readouts, and the hidden orbit control can retarget it.
  const starfield = makeStarfield();
  scene.add(starfield);

  const earth = makeEarth();
  scene.add(earth.group);
  // With reduced motion there is no render loop, so draw again once the coastlines exist.
  earth.onReady = () => prefersReducedMotion && renderFrame(0);

  const MU = 398600.4418; // km³/s², Earth's gravitational parameter
  const EARTH_KM = 6371; // mean radius
  const OMEGA_E = 7.2921159e-5; // rad/s, sidereal rotation rate
  const AXIAL_TILT = (23.44 * Math.PI) / 180;
  const WARP = 30; // sim seconds per real second
  const KM_TO_SCENE = EARTH_R / EARTH_KM;

  // Orbit classes the control steps through (typical altitudes; GEO is the geostationary belt).
  const REGIMES = [
    { name: "VLEO", altKm: 300, e: 0.0005 },
    { name: "LEO", altKm: 550, e: 0.001 },
    { name: "MEO", altKm: 10400, e: 0.02 },
    { name: "GEO", altKm: 35786, e: 0.0002 },
  ];
  const START_REGIME = 2;

  // Target orbit (what the control asks for) and the current one easing toward it.
  const target = {
    a: EARTH_KM + REGIMES[START_REGIME].altKm,
    e: REGIMES[START_REGIME].e,
    inc: (51.6 * Math.PI) / 180,
  };
  const orbit = { ...target, raan: 0, argp: 0 };
  let meanAnomaly = 0;
  let earthAngle = 0;

  const sat = {
    eqPos: new THREE.Vector3(), // equatorial frame
    pos: new THREE.Vector3(), // scene frame
    normal: new THREE.Vector3(),
    rKm: 0,
    speed: 0,
    lat: 0,
    lon: 0,
  };
  const _q = new THREE.Quaternion();
  const _axisX = new THREE.Vector3(1, 0, 0);
  const _axisY = new THREE.Vector3(0, 1, 0);
  const _local = new THREE.Vector3();
  const tiltQ = new THREE.Quaternion();

  // Place the satellite from the current orbit elements, meanAnomaly and earthAngle.
  function place() {
    // Kepler: mean anomaly → eccentric anomaly (Newton) → true anomaly and radius.
    const M = meanAnomaly;
    let E = M;
    for (let i = 0; i < 6; i++) E -= (E - orbit.e * Math.sin(E) - M) / (1 - orbit.e * Math.cos(E));
    const nu = 2 * Math.atan2(Math.sqrt(1 + orbit.e) * Math.sin(E / 2), Math.sqrt(1 - orbit.e) * Math.cos(E / 2));
    sat.rKm = orbit.a * (1 - orbit.e * Math.cos(E));
    sat.speed = Math.sqrt(MU * (2 / sat.rKm - 1 / orbit.a)); // vis-viva
    const u = orbit.argp + nu; // argument of latitude

    // Equatorial inertial frame: orbit point, tilted about the node line, then turned by RAAN.
    sat.eqPos.set(-Math.cos(u), 0, Math.sin(u)).multiplyScalar(sat.rKm * KM_TO_SCENE);
    _q.setFromAxisAngle(_axisX, orbit.inc);
    sat.eqPos.applyQuaternion(_q);
    sat.normal.set(0, 1, 0).applyQuaternion(_q);
    _q.setFromAxisAngle(_axisY, orbit.raan);
    sat.eqPos.applyQuaternion(_q);
    sat.normal.applyQuaternion(_q);

    // Earth-fixed frame: undo Earth's rotation angle, then read latitude/longitude.
    earth.spin.rotation.y = earthAngle;
    _local.copy(sat.eqPos).applyAxisAngle(_axisY, -earthAngle);
    sat.lat = Math.asin(_local.y / _local.length());
    sat.lon = Math.atan2(_local.z, -_local.x);

    // Scene frame: apply the axial tilt.
    sat.pos.copy(sat.eqPos).applyQuaternion(tiltQ);
    sat.normal.applyQuaternion(tiltQ);

    // Keep the sun a little behind and beside the satellite, so the face we see stays mostly
    // lit and the day/night line always crosses part of the globe.
    SUN_DIR.copy(sat.pos).normalize().applyAxisAngle(sat.normal, -0.75);
    SUN_DIR.addScaledVector(sat.normal, 0.35).normalize();
  }

  // Start every visit directly above Indonesia (2°S, 118°E): pick the argument of perigee
  // that puts the satellite at that latitude, then turn the orbit plane (RAAN) so the
  // longitude lines up. The tilt is about that first line of sight, so the axis leans in
  // the screen plane and Indonesia first appears rotated by the axial tilt.
  const START = { lat: (-2 * Math.PI) / 180, lon: (118 * Math.PI) / 180 };
  orbit.argp = Math.asin(-Math.sin(START.lat) / Math.sin(orbit.inc));
  place();
  orbit.raan = START.lon - sat.lon;
  place();
  tiltQ.setFromAxisAngle(sat.eqPos.clone().normalize(), -AXIAL_TILT);
  earth.group.quaternion.copy(tiltQ);
  place();

  // Advance the sim by dt real seconds, easing the orbit toward its target.
  function step(dt) {
    const ease = Math.min(1, dt * 2.2);
    orbit.a = Math.exp(Math.log(orbit.a) + (Math.log(target.a) - Math.log(orbit.a)) * ease);
    orbit.e += (target.e - orbit.e) * ease;
    orbit.inc += (target.inc - orbit.inc) * ease;
    const simDt = dt * WARP;
    meanAnomaly = (meanAnomaly + Math.sqrt(MU / orbit.a ** 3) * simDt) % (Math.PI * 2);
    earthAngle = (earthAngle + OMEGA_E * simDt) % (Math.PI * 2);
    place();
  }

  // Top-bar readouts, refreshed a few times a second.
  const readouts = {
    lat: document.getElementById("tm-lat"),
    lon: document.getElementById("tm-lon"),
    alt: document.getElementById("tm-alt"),
    vel: document.getElementById("tm-vel"),
    ecc: document.getElementById("tm-ecc"),
    period: document.getElementById("tm-period"),
  };
  const deg = (rad) => (rad * 180) / Math.PI;
  function writeTelemetry() {
    if (!readouts.lat) return;
    const lat = deg(sat.lat);
    const lon = deg(sat.lon);
    readouts.lat.textContent = `${Math.abs(lat).toFixed(2).padStart(5, "0")}°${lat >= 0 ? "N" : "S"}`;
    readouts.lon.textContent = `${Math.abs(lon).toFixed(2).padStart(6, "0")}°${lon >= 0 ? "E" : "W"}`;
    readouts.alt.textContent = Math.round(sat.rKm - EARTH_KM).toLocaleString("en-US");
    readouts.vel.textContent = sat.speed.toFixed(3);
    if (readouts.ecc) readouts.ecc.textContent = orbit.e < 0.01 ? orbit.e.toFixed(4) : orbit.e.toFixed(2);
    if (readouts.period) readouts.period.textContent = ((2 * Math.PI) / Math.sqrt(MU / orbit.a ** 3) / 3600).toFixed(1);
  }

  // Framing: keep Earth's upper limb at the same height on screen at any altitude, so low
  // orbits look along the horizon and high ones see a small globe. Earth sits right of
  // centre on wide screens when there is room to.
  let aspectNow = 1;
  function framing() {
    const alpha = Math.asin(Math.min(0.999, EARTH_KM / sat.rKm)); // Earth's angular radius
    const wide = clamp((aspectNow - 0.7) / 0.9, 0, 1);
    const high = clamp((sat.rKm / EARTH_KM - 1.4) / 1.0, 0, 1);
    return {
      // A small, distant Earth only shifts as far as keeps it fully on screen.
      yaw: Math.min(0.5, alpha * 1.1 + 0.12) * wide * high,
      pitch: alpha - (aspectNow < 0.9 ? 0.17 : 0.227),
    };
  }

  // ── State ────────────────────────────────────────────────────────────────
  let width = 0;
  let height = 0;
  let running = true;
  let lastTime = 0;
  let elapsed = 0;
  let lastReadout = 0;

  // Smoothed pointer, used for the parallax.
  const ptr = { x: 0, y: 0, tx: 0, ty: 0 };
  const _up = new THREE.Vector3(0, 1, 0);
  const _dir = new THREE.Vector3();

  function resize() {
    width = window.innerWidth;
    height = window.innerHeight;
    renderer.setSize(width, height, false);
    starUniforms.uPR.value = renderer.getPixelRatio();
    camera.aspect = width / height;
    aspectNow = camera.aspect;
    camera.fov = 46;
    camera.updateProjectionMatrix();
    if (prefersReducedMotion) renderFrame(0);
  }

  // ── Per-frame composition ────────────────────────────────────────────────
  function renderFrame(dt) {
    if (dt > 0) step(dt);

    // Scene +y is "up" (the axis leans 23.44° from it). Near the scene's poles that
    // breaks down, so fall back to the orbit normal there.
    camera.position.copy(sat.pos);
    _dir.copy(sat.pos).normalize();
    _up.set(0, 1, 0);
    if (Math.abs(_dir.y) > 0.97) _up.copy(sat.normal);
    camera.up.copy(_up);
    camera.lookAt(0, 0, 0);
    const { yaw, pitch } = framing();
    camera.rotateY(yaw - ptr.x * 0.03);
    camera.rotateX(pitch - ptr.y * 0.02);

    starUniforms.uTime.value = elapsed * 0.001;

    if (elapsed - lastReadout > 250 || prefersReducedMotion) {
      lastReadout = elapsed;
      writeTelemetry();
    }

    renderer.render(scene, camera);
  }

  // Hidden orbit control (see initOrbitControl): retarget altitude class and inclination.
  const orbitApi = {
    regimes: REGIMES.map((r) => r.name),
    regimeIndex: START_REGIME,
    inclinationDeg: 51.6,
    setOrbit({ regimeIndex = orbitApi.regimeIndex, inclinationDeg = orbitApi.inclinationDeg }) {
      orbitApi.regimeIndex = regimeIndex;
      orbitApi.inclinationDeg = inclinationDeg;
      target.a = EARTH_KM + REGIMES[regimeIndex].altKm;
      target.e = REGIMES[regimeIndex].e;
      target.inc = (inclinationDeg * Math.PI) / 180;
      if (prefersReducedMotion) {
        Object.assign(orbit, target);
        place();
        renderFrame(0);
      }
    },
  };

  function animate(now) {
    if (!running) return;
    if (!lastTime) lastTime = now;
    const dt = Math.min(0.05, (now - lastTime) / 1000);
    lastTime = now;
    elapsed += dt * 1000;

    ptr.x += (ptr.tx - ptr.x) * Math.min(1, dt * 3.5);
    ptr.y += (ptr.ty - ptr.y) * Math.min(1, dt * 3.5);

    // A project or album covers the whole background: skip drawing it until they close.
    if (!document.body.classList.contains("modal-open")) renderFrame(dt);
    requestAnimationFrame(animate);
  }

  // ── Wire up ──────────────────────────────────────────────────────────────
  resize();
  window.addEventListener("resize", resize);

  if (prefersReducedMotion) return orbitApi;

  window.addEventListener(
    "pointermove",
    (e) => {
      ptr.tx = (e.clientX / window.innerWidth - 0.5) * 2;
      ptr.ty = (e.clientY / window.innerHeight - 0.5) * 2;
    },
    { passive: true }
  );
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      running = false;
    } else {
      running = true;
      lastTime = 0;
      requestAnimationFrame(animate);
    }
  });

  requestAnimationFrame(animate);
  return orbitApi;
}

function createSpacecraftScene() {
  const canvas = document.querySelector("#craftScene");
  if (!canvas) return;

  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 100);
  camera.position.set(0, 0.9, 8);

  const group = new THREE.Group();
  scene.add(group);

  const rose = new THREE.Color("#f4b6c2");
  const graphite = new THREE.Color("#1a2233");
  const white = new THREE.Color("#f9fafb");

  const bodyMaterial = new THREE.MeshStandardMaterial({
    color: graphite,
    metalness: 0.82,
    roughness: 0.28,
    emissive: new THREE.Color("#080c16"),
  });

  const accentMaterial = new THREE.MeshStandardMaterial({
    color: rose,
    metalness: 0.7,
    roughness: 0.22,
    emissive: new THREE.Color("#2c111a"),
    emissiveIntensity: 0.22,
  });

  const lineMaterial = new THREE.LineBasicMaterial({
    color: rose,
    transparent: true,
    opacity: 0.36,
  });

  const bus = new THREE.Mesh(new THREE.BoxGeometry(1.35, 1.05, 1.05), bodyMaterial);
  group.add(bus);

  const nose = new THREE.Mesh(new THREE.ConeGeometry(0.52, 0.95, 6), bodyMaterial);
  nose.rotation.z = -Math.PI / 2;
  nose.position.x = 1.12;
  group.add(nose);

  const antenna = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 1.8, 12), accentMaterial);
  antenna.rotation.z = Math.PI / 2;
  antenna.position.x = -1.25;
  antenna.position.y = 0.28;
  group.add(antenna);

  const dish = new THREE.Mesh(new THREE.ConeGeometry(0.42, 0.28, 32, 1, true), accentMaterial);
  dish.rotation.z = Math.PI / 2;
  dish.position.x = -2.12;
  dish.position.y = 0.28;
  group.add(dish);

  const panelMaterial = new THREE.MeshStandardMaterial({
    color: new THREE.Color("#101827"),
    metalness: 0.52,
    roughness: 0.34,
    emissive: new THREE.Color("#190d16"),
    emissiveIntensity: 0.18,
  });

  [-1, 1].forEach((side) => {
    const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 1.2, 10), accentMaterial);
    arm.position.y = side * 0.93;
    group.add(arm);

    const panel = new THREE.Mesh(new THREE.BoxGeometry(2.25, 0.08, 0.82), panelMaterial);
    panel.position.y = side * 1.55;
    panel.rotation.z = side * 0.03;
    group.add(panel);

    const panelLines = new THREE.Group();
    for (let index = -2; index <= 2; index += 1) {
      const points = [
        new THREE.Vector3(index * 0.36, side * 1.502, -0.42),
        new THREE.Vector3(index * 0.36, side * 1.502, 0.42),
      ];
      panelLines.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(points), lineMaterial));
    }
    group.add(panelLines);
  });

  const orbitGroup = new THREE.Group();
  const orbitMaterial = new THREE.LineBasicMaterial({ color: white, transparent: true, opacity: 0.12 });
  for (let index = 0; index < 3; index += 1) {
    const curve = new THREE.EllipseCurve(0, 0, 2.6 + index * 0.5, 0.95 + index * 0.22, 0, Math.PI * 2);
    const points = curve.getPoints(160).map((point) => new THREE.Vector3(point.x, point.y, 0));
    const orbit = new THREE.Line(new THREE.BufferGeometry().setFromPoints(points), orbitMaterial);
    orbit.rotation.x = Math.PI * 0.55;
    orbit.rotation.z = index * 0.62;
    orbitGroup.add(orbit);
  }
  scene.add(orbitGroup);

  const keyLight = new THREE.PointLight("#f8cad4", 3.2, 20);
  keyLight.position.set(4, 4, 6);
  scene.add(keyLight);

  const fillLight = new THREE.DirectionalLight("#94a3b8", 1.3);
  fillLight.position.set(-3, 2, 4);
  scene.add(fillLight);
  scene.add(new THREE.AmbientLight("#ffffff", 0.48));

  function resize() {
    const { width, height } = canvas.getBoundingClientRect();
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  }

  function animate(time = 0) {
    const seconds = time * 0.001;
    group.rotation.y = seconds * 0.2;
    group.rotation.x = Math.sin(seconds * 0.55) * 0.08;
    orbitGroup.rotation.z = seconds * 0.08;
    orbitGroup.rotation.y = Math.sin(seconds * 0.3) * 0.12;
    renderer.render(scene, camera);
    if (!prefersReducedMotion) requestAnimationFrame(animate);
  }

  resize();
  animate();
  window.addEventListener("resize", resize);
}

function bindHoldToOpen(element, getMediaData) {
  let holdTimeout = null;
  let isHoldActive = false;
  let startX = 0;
  let startY = 0;

  const onDown = (e) => {
    if (e.button !== undefined && e.button !== 0) return;

    startX = e.clientX;
    startY = e.clientY;
    isHoldActive = false;
    element.dataset.wasHold = "false";

    if (holdTimeout) clearTimeout(holdTimeout);
    holdTimeout = setTimeout(() => {
      isHoldActive = true;
      element.dataset.wasHold = "true";
      if (mediaViewerOverlay) {
        mediaViewerOverlay.classList.add("peeking");
      }
      const data = getMediaData();
      if (Array.isArray(data.items)) {
        openMediaItems(data.items, data.index);
      } else {
        openRawMediaViewer(data.item);
      }
    }, 1000);

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const onMove = (e) => {
    const dist = Math.hypot(e.clientX - startX, e.clientY - startY);
    if (dist > 6) {
      if (holdTimeout) {
        clearTimeout(holdTimeout);
        holdTimeout = null;
      }
      if (isHoldActive) {
        isHoldActive = false;
        closeMediaViewer();
      }
      cleanup();
    }
  };

  const onUp = (e) => {
    if (holdTimeout) {
      clearTimeout(holdTimeout);
      holdTimeout = null;
    }
    if (isHoldActive) {
      isHoldActive = false;
      closeMediaViewer();
    }
    cleanup();
  };

  const cleanup = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
  };

  element.addEventListener("pointerdown", onDown);
  element.addEventListener("contextmenu", (e) => e.preventDefault());
}

function initPhotoRoll() {
  const roll = document.querySelector(".photo-roll");
  const track = document.querySelector(".roll-track");
  const toggle = document.querySelector(".roll-toggle");
  if (!roll || !track) return;

  let isDragging = false;
  let dragAxis = null;
  let startX = 0;
  let startY = 0;
  let currentOffset = 0;
  let startOffset = 0;
  let dragDistance = 0;
  let focusTarget = null;

  // Auto-scroll stops for any of these; WCAG 2.2.2 needs the explicit user pause.
  let userPaused = prefersReducedMotion;
  let hoverPaused = false;
  let focusPaused = false;
  let offscreen = false;

  const baseSpeed = 0.22;

  function getLoopSize() {
    const half = Math.floor(track.children.length / 2);
    if (half <= 0) return 0;
    return track.children[half].offsetLeft - track.children[0].offsetLeft;
  }

  function wrapOffset(offset) {
    const loopSize = getLoopSize();
    if (loopSize <= 0) return offset;
    if (offset > 0) return offset - loopSize;
    if (Math.abs(offset) >= loopSize) return offset + loopSize;
    return offset;
  }

  function syncToggle() {
    if (!toggle) return;
    toggle.setAttribute("aria-pressed", String(userPaused));
    toggle.setAttribute("aria-label", userPaused ? "Play build log" : "Pause build log");
  }

  function handleStart(e) {
    isDragging = true;
    dragAxis = null;
    focusTarget = null;
    roll.classList.add("grabbing");

    const point = e.type.startsWith("touch") ? e.touches[0] : e;
    startX = point.clientX;
    startY = point.clientY;
    startOffset = currentOffset;
    dragDistance = 0;
  }

  function handleMove(e) {
    if (!isDragging) return;

    const point = e.type.startsWith("touch") ? e.touches[0] : e;
    const deltaX = point.clientX - startX;
    const deltaY = point.clientY - startY;

    // On touch, a mostly-vertical swipe is a page scroll: let it through.
    if (e.type === "touchmove" && dragAxis === null && Math.hypot(deltaX, deltaY) > 6) {
      dragAxis = Math.abs(deltaX) > Math.abs(deltaY) ? "x" : "y";
    }
    if (dragAxis === "y") {
      handleEnd();
      return;
    }

    if (e.cancelable) {
      e.preventDefault();
    }

    dragDistance = Math.abs(deltaX);
    if (getLoopSize() <= 0) return;

    currentOffset = wrapOffset(startOffset + deltaX);
    updateTransform();
  }

  function handleEnd() {
    if (!isDragging) return;
    isDragging = false;
    roll.classList.remove("grabbing");
  }

  function updateTransform() {
    track.style.transform = `translateX(${currentOffset}px)`;
  }

  function tick() {
    if (!isDragging && !offscreen) {
      if (focusTarget !== null) {
        currentOffset += (focusTarget - currentOffset) * 0.18;
        if (Math.abs(focusTarget - currentOffset) < 0.5) currentOffset = focusTarget;
        updateTransform();
      } else if (!userPaused && !hoverPaused && !focusPaused) {
        const loopSize = getLoopSize();
        if (loopSize > 0) {
          currentOffset = wrapOffset(currentOffset - baseSpeed);
          updateTransform();
        }
      }
    }
    requestAnimationFrame(tick);
  }

  roll.addEventListener("mousedown", handleStart);
  window.addEventListener("mousemove", handleMove, { passive: false });
  window.addEventListener("mouseup", handleEnd);

  roll.addEventListener("touchstart", handleStart, { passive: true });
  window.addEventListener("touchmove", handleMove, { passive: false });
  window.addEventListener("touchend", handleEnd);
  window.addEventListener("touchcancel", handleEnd);

  roll.addEventListener("mouseenter", () => {
    hoverPaused = true;
  });
  roll.addEventListener("mouseleave", () => {
    hoverPaused = false;
  });

  // Keyboard: pause while a frame has focus and glide that frame into view.
  // Focusing a clipped frame makes the browser scroll the roll natively; fold that scroll
  // into the transform offset so the marquee keeps a single source of truth.
  roll.addEventListener("scroll", () => {
    if (!roll.scrollLeft) return;
    currentOffset = wrapOffset(currentOffset - roll.scrollLeft);
    roll.scrollLeft = 0;
    updateTransform();
  });

  roll.addEventListener("focusin", (e) => {
    focusPaused = true;
    const frame = e.target.closest(".roll-frame");
    if (!frame) return;
    const centred = -(frame.offsetLeft + frame.offsetWidth / 2 - roll.clientWidth / 2);
    focusTarget = Math.min(0, centred);
    if (prefersReducedMotion) {
      currentOffset = focusTarget;
      focusTarget = null;
      updateTransform();
    }
  });
  roll.addEventListener("focusout", (e) => {
    if (roll.contains(e.relatedTarget)) return;
    focusPaused = false;
    focusTarget = null;
  });

  toggle?.addEventListener("click", () => {
    userPaused = !userPaused;
    focusTarget = null;
    syncToggle();
  });
  syncToggle();

  new IntersectionObserver((entries) => {
    offscreen = !entries[0].isIntersecting;
  }).observe(roll);

  track.querySelectorAll("img, a, span").forEach((el) => {
    el.addEventListener("dragstart", (e) => e.preventDefault());
  });

  const frames = [...track.querySelectorAll(".roll-frame")];
  const uniqueImages = [];
  frames.forEach((frame) => {
    const img = frame.querySelector("img");
    if (img && !uniqueImages.some((item) => item.src === img.src)) {
      uniqueImages.push({
        type: "image",
        src: img.src,
        alt: img.alt || "About photo",
        description: img.alt || "Build and testing phase documentation photo.",
        noSidebar: true
      });
    }
  });

  frames.forEach((frame) => {
    const img = frame.querySelector("img");
    if (!img) return;
    const indexOfFrame = () => Math.max(0, uniqueImages.findIndex((item) => item.src === img.src));

    frame.addEventListener("click", (e) => {
      // detail === 0 means keyboard activation, which never follows a drag.
      if (e.detail !== 0 && dragDistance > 5) return;
      if (frame.dataset.wasHold === "true") {
        frame.dataset.wasHold = "false";
        return;
      }
      openMediaItems(uniqueImages, indexOfFrame());
    });

    bindHoldToOpen(frame, () => ({
      items: uniqueImages,
      index: indexOfFrame()
    }));
  });

  const portraitButton = document.querySelector(".portrait-button");
  const profileImg = portraitButton?.querySelector("img");
  if (portraitButton && profileImg) {
    const portraitItem = () => ({
      type: "image",
      src: profileImg.src,
      alt: profileImg.alt || "Carl Louis Profile",
      description: "Carl Louis - BEng Aerospace Engineering graduate, Singapore Institute of Technology.",
      noSidebar: true
    });

    portraitButton.addEventListener("click", () => {
      if (portraitButton.dataset.wasHold === "true") {
        portraitButton.dataset.wasHold = "false";
        return;
      }
      openRawMediaViewer(portraitItem());
    });

    bindHoldToOpen(portraitButton, () => ({ item: portraitItem() }));
  }

  tick();
}

function initScrollSpy() {
  const links = [...document.querySelectorAll('.nav-links a[href^="#"]')];
  const hero = document.getElementById("top");
  const sections = links.map((link) => document.querySelector(link.getAttribute("href"))).filter(Boolean);
  if (!sections.length) return;

  const setActive = (id) => {
    links.forEach((link) => {
      if (link.getAttribute("href") === `#${id}`) {
        link.setAttribute("aria-current", "true");
      } else {
        link.removeAttribute("aria-current");
      }
    });
  };

  // A thin band across the middle of the viewport decides which section is "current".
  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) setActive(entry.target.id);
      });
    },
    { rootMargin: "-45% 0px -50% 0px" }
  );
  [hero, ...sections].filter(Boolean).forEach((section) => observer.observe(section));
}

// Hero name: split into letters so they can rise in a staggered spring.
function initHeroTitle() {
  const title = document.getElementById("hero-title");
  if (!title) return;
  const text = title.textContent.trim();
  title.setAttribute("aria-label", text);
  title.innerHTML = [...text]
    .map((char, i) => `<span class="char" aria-hidden="true" style="--c: ${i}">${char}</span>`)
    .join("");
  title.classList.add("is-split");
}

// Scroll progress line under the top bar, and the background dimming once the hero is gone.
// (The orbit readouts in the top bar are written by createSpacefield.)
function initTopbarTelemetry() {
  const bar = document.getElementById("tm-progress");
  const canvas = document.getElementById("spacefield");

  let queued = false;
  const update = () => {
    queued = false;
    const max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    const progress = Math.min(1, Math.max(0, window.scrollY / max));
    bar?.style.setProperty("--progress", progress.toFixed(4));
    // Dim the background once the hero has scrolled away, so it never competes with content.
    if (canvas) {
      const away = Math.min(1, window.scrollY / (window.innerHeight * 0.85));
      canvas.style.opacity = (0.9 - away * 0.55).toFixed(3);
    }
  };
  window.addEventListener(
    "scroll",
    () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(update);
    },
    { passive: true }
  );
  window.addEventListener("resize", update);
  update();
}

// Rolling number: one 0–9 strip per digit that springs to its value; other characters stay put.
function setRollingNumber(el, text) {
  const shape = text.replace(/\d/g, "0");
  if (el.dataset.shape !== shape) {
    el.dataset.shape = shape;
    el.innerHTML = [...text]
      .map((char) =>
        /\d/.test(char)
          ? `<span class="roll-col"><span class="roll-strip">${"0123456789".split("").map((d) => `<span>${d}</span>`).join("")}</span></span>`
          : `<span>${char}</span>`
      )
      .join("");
  }
  [...text].forEach((char, i) => {
    const strip = el.children[i]?.querySelector(".roll-strip");
    if (strip) strip.style.setProperty("--d", char);
  });
}

// Easter egg in the top bar: click the orbit readout to arm it, then drag sideways to change
// inclination (0–180°) or up/down to step VLEO → LEO → MEO → GEO. Arrow keys work too.
// The first click only arms it. It disarms after 1.2 s without a drag, or once you do
// anything else; the chosen orbit stays.
function initOrbitControl(api) {
  const control = document.getElementById("tm-orbit");
  const regimeEl = document.getElementById("tm-regime");
  const incEl = document.getElementById("tm-inc");
  if (!control || !regimeEl || !incEl || !api) return;

  const SPRING = getComputedStyle(document.documentElement).getPropertyValue("--spring").trim() || "ease-out";
  let regimeIndex = api.regimeIndex;
  let inclination = api.inclinationDeg;
  let idleTimer = null;
  setRollingNumber(incEl, inclination.toFixed(1));

  const describe = () =>
    control.setAttribute("aria-label", `Orbit ${api.regimes[regimeIndex]}, inclination ${inclination.toFixed(1)} degrees`);

  const disarm = () => {
    control.classList.remove("is-active", "is-dragging");
    control.setAttribute("aria-pressed", "false");
    clearTimeout(idleTimer);
  };
  const keepAlive = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(disarm, 1200);
  };
  const arm = () => {
    control.classList.add("is-active");
    control.setAttribute("aria-pressed", "true");
    keepAlive();
  };

  const showRegime = (direction) => {
    // Every label already there leaves (several can be mid-slide after a quick swipe).
    const leaving = [...regimeEl.children];
    const next = document.createElement("span");
    next.textContent = api.regimes[regimeIndex];
    regimeEl.appendChild(next);
    if (prefersReducedMotion) {
      leaving.forEach((el) => el.remove());
      return;
    }
    const timing = { duration: 520, easing: SPRING };
    next.animate([{ transform: `translateY(${direction * 100}%)` }, { transform: "none" }], timing);
    leaving.forEach((el) => {
      el.getAnimations().forEach((animation) => animation.cancel());
      el.animate([{ transform: "none", opacity: 1 }, { transform: `translateY(${-direction * 100}%)`, opacity: 0 }], { ...timing, fill: "forwards" })
        .finished.then(() => el.remove(), () => el.remove());
    });
  };

  const setInclination = (value) => {
    const next = Math.round(Math.min(180, Math.max(0, value)) * 10) / 10;
    if (next === inclination) return;
    inclination = next;
    setRollingNumber(incEl, inclination.toFixed(1));
    api.setOrbit({ inclinationDeg: inclination });
    describe();
  };

  const stepRegime = (delta) => {
    const next = Math.min(api.regimes.length - 1, Math.max(0, regimeIndex + delta));
    if (next === regimeIndex) return;
    regimeIndex = next;
    showRegime(delta > 0 ? 1 : -1);
    api.setOrbit({ regimeIndex });
    describe();
  };

  // Pointer: the first press arms it; a drag locks to one axis after a few pixels.
  let drag = null;
  control.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    // The first click only arms it; adjusting needs a press on the already armed control.
    if (!control.classList.contains("is-active")) {
      arm();
      return;
    }
    keepAlive();
    control.setPointerCapture(event.pointerId);
    drag = { x: event.clientX, y: event.clientY, axis: null, inc: inclination, steps: 0 };
  });
  control.addEventListener("pointermove", (event) => {
    if (!drag) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.axis && Math.hypot(dx, dy) > 6) {
      drag.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      control.classList.add("is-dragging");
    }
    if (drag.axis === "x") {
      setInclination(drag.inc + dx * 0.25); // 4 px per degree
    } else if (drag.axis === "y") {
      const steps = Math.trunc(-dy / 28); // swipe up = higher orbit
      if (steps !== drag.steps) {
        stepRegime(steps - drag.steps);
        drag.steps = steps;
      }
    }
    clearTimeout(idleTimer); // never times out mid-drag
  });
  const endDrag = () => {
    if (drag) keepAlive(); // the 1.2 s countdown restarts when the drag ends
    drag = null;
    control.classList.remove("is-dragging");
  };
  control.addEventListener("pointerup", endDrag);
  control.addEventListener("pointercancel", endDrag);

  // Keyboard: Enter/Space arms it (a click), arrows adjust while armed.
  control.addEventListener("click", (event) => {
    if (event.detail === 0) {
      if (control.classList.contains("is-active")) disarm();
      else arm();
    }
  });
  control.addEventListener("keydown", (event) => {
    if (!control.classList.contains("is-active")) return;
    const moves = { ArrowLeft: () => setInclination(inclination - 1), ArrowRight: () => setInclination(inclination + 1), ArrowUp: () => stepRegime(1), ArrowDown: () => stepRegime(-1) };
    if (event.key === "Escape") {
      disarm();
      return;
    }
    if (!moves[event.key]) return;
    event.preventDefault();
    moves[event.key]();
    keepAlive();
  });

  // Doing anything else puts it back to normal.
  document.addEventListener("pointerdown", (event) => {
    if (!control.contains(event.target)) disarm();
  }, true);
  window.addEventListener("scroll", disarm, { passive: true });
  control.addEventListener("blur", disarm);
}

initOrbitControl(createSpacefield());
createSpacecraftScene();
initPhotoRoll();
initScrollSpy();
initHeroTitle();
initTopbarTelemetry();

/* ── Project Detail Modal ── */

// FWISH capstone LES clips: three configurations, four camera planes each.
const LES_VIEWS = [
  { file: "top", title: "Top Plane", plane: "a horizontal plane cutting through both wings, coloured by Z-vorticity" },
  { file: "midwing", title: "Mid-Wing Plane", plane: "a side-view plane at mid-span through both wings" },
  { file: "rear-le", title: "Rear Wing Leading Edge", plane: "a cross-flow plane at the rear wing's leading edge, coloured by Y-vorticity, where the front wing's wake arrives" },
  { file: "rear-quarter-chord", title: "Rear Wing Quarter Chord", plane: "a cross-flow plane at the rear wing's quarter chord" },
];

// Each clip covers 4 s of simulated flow, played over 20 s.
const LES_SIM_SECONDS = 4;
const LES_CLIP_SECONDS = 20;
const LES_TIMESCALE = `${LES_SIM_SECONDS} s of simulated flow played over ${LES_CLIP_SECONDS} s (${LES_CLIP_SECONDS / LES_SIM_SECONDS}x slow motion).`;

function lesAlbum(config, label, summary) {
  const base = `./assets/projects/fwish-personal-ground-effect-craft/les/${config}`;
  return {
    type: "album",
    label,
    images: LES_VIEWS.map((view) => ({
      type: "video",
      src: `${base}/${view.file}.mp4`,
      poster: `${base}/${view.file}.jpg`,
      autoplay: true,
      alt: `${label.replace("LES Simulation | ", "")}: ${view.title}`,
      description: `LES wake simulation of ${summary}, viewed on ${view.plane}. ${LES_TIMESCALE}`,
    })),
  };
}

const projectData = {
  "drone-scratch": {
    label: "UAV DESIGN",
    type: "UAV-01 / Flight Controller",
    title: "Ground-up UAV Flight Control Stack",
    description:
      "Built from scratch to understand how flight actually works. Combining embedded control, sensor fusion, actuator logic, and flight dynamics into a working UAV platform.",
    pins: {
      top: { label: "CTRL LOOP RATE", value: "400 Hz" },
      bottom: { label: "STATE ESTIMATION", value: "IMU / Gyro" },
    },
    telemetry: [
      { label: "STATUS", value: "COMPLETED & CRASHED" },
    ],
    media: [
      {
        type: "image",
        src: "./assets/projects/diy-uav-flight-control-stack/DC_ESC_PDB.jpg",
        alt: "DC Motor ESC & Power Distribution Board",
        description: "A self-made, self-soldered electronic speed controller (ESC) and power distribution board (PDB) designed and fabricated to distribute current and handle drive signals on the custom quadcopter platform."
      },
      {
        type: "image",
        src: "./assets/projects/diy-uav-flight-control-stack/PID_tuning_simulink.jpg",
        alt: "PID Tuning Simulink Simulation",
        description: "Simulink workflow model used to calculate and simulate the optimized PID coefficients for roll, pitch, and yaw control loops according to the drone's physical parameters."
      },
      {
        type: "video",
        src: "./assets/projects/diy-uav-flight-control-stack/response_and_threshold_test.mp4",
        alt: "Sensor Response & Actuator Threshold Testing",
        description: "Dynamic checking IMU sensor response rates and actuator input thresholds, validating that control outputs do not go rogue or overvolt the motors."
      },
      {
        type: "video",
        src: "./assets/projects/diy-uav-flight-control-stack/sensor_fusion.mp4",
        alt: "Sensor Fusion",
        description: "Testing the sensor fusion of IMU and Barometer to fix the altitude drift."
      }
    ],
    tags: ["ESP32", "Kalman Filter", "Cascade PID", "Simulink", "MIT Inventor App", "C++"],
    flightTimeline: {
      badges: [
        { label: "CTRL LOOP RATE", value: "400 Hz" },
        { label: "PROPULSION", value: "Brushed DC Motors" },
        { label: "MICROCONTROLLER", value: "ESP32" },
        { label: "TELEMETRY", value: "Bluetooth" },
      ],
      steps: [
        {
          badge: "DESIGN",
          title: "SYSTEM ARCHITECTURE & AIRFRAME DESIGN",
          description: "Architecture definition, including airframe geometry, propulsion layout, control strategy, and embedded system requirements.",
        },
        {
          badge: "BUILD",
          title: "HARDWARE & CONTROL STACK INTEGRATION",
          description: "Airframe fabrication, electronics integration, embedded firmware implementation, and actuator interfacing.",
        },
        {
          badge: "VALIDATE",
          title: "BENCH VALIDATION",
          description: "Sensor readings, control loop timing, actuator response, and motor mixing verified before flight testing.",
        },
        {
          badge: "FLIGHT",
          title: "FLIGHT TEST",
          description: "Controlled flight testing conducted to evaluate stabilisation behaviour, estimator performance, and controller response.",
        },
        {
          badge: "FAILURE",
          title: "LOSS OF VEHICLE",
          description: "Communication instability resulted in loss of command authority, leading to a crashed on to a wall",
          critical: true,
        },
        {
          badge: "LEARN",
          title: "POST-CRASH LESSON",
          description: "Communication bandwidth and reliability limitations identified, highlighting the need for more robust telemetry architecture.",
          conclusion: true,
        },
      ],
    },
  },
  "fwish-gev": {
    label: "WORK IN PROGRESS",
    type: "GEV-01 / Aerodynamics",
    title: "FWISH | Personal Wing-In-Ground Effect Craft",
    description:
      "A personal wing-in-ground-effect (WIG) craft research and prototyping platform designed to exploit aerodynamic lift enhancements when operating close to flat boundaries. The project involves CFD simulation of high-pressure ground cushioning, aerodynamic wing-profile design, and construction of scaled prototypes to evaluate pitch stability, height-sensing control loops, and thrust line optimizations.",
    pins: null,
    telemetry: [
      { label: "STATUS", value: "Prototyping" },
    ],
    media: [
      {
        type: "pdf",
        src: "./assets/projects/fwish-personal-ground-effect-craft/Carl_Louis_Capstone_Report_LES_Based_Investigation_of_Unsteady_Wake.pdf",
        label: "Capstone Report",
        description: "Undergraduate capstone research investigating unsteady wake interactions between tandem wings in FWISH. The project used LES CFD simulations to analyse aerodynamic coupling, wake behaviour, and stability implications for FWISH personal ground-effect craft development."
      },
      lesAlbum("original", "LES Simulation | Original Tandem Wings", "the original tandem-wing layout with no Gurney flap"),
      lesAlbum("gurney-out", "LES Simulation | Gurney Flap Out", "the Gurney flap modification facing outward"),
      lesAlbum("gurney-in", "LES Simulation | Gurney Flap In", "the Gurney flap modification facing inward"),
      {
        type: "image",
        src: "./assets/about/FWISH_V0_display_build.jpg",
        alt: "Display Model Build",
        description: "The physical construction and structural assembly phase of the FWISH V0 display model."
      },
      {
        type: "image",
        src: "./assets/projects/fwish-personal-ground-effect-craft/v0-display-wings.jpg",
        alt: "Display Wings",
        description: "Fabricated wings for the FWISH v0 display model craft."
      },
      {
        type: "video",
        src: "./assets/projects/fwish-personal-ground-effect-craft/manufacturing.mp4",
        alt: "Manufacturing Evidence",
        description: "Manufacturing of foam core for the FWISH v0 display model craft."
      },
      {
        type: "album",
        label: "Early Design Analysis",
        images: [
          {
            type: "image",
            src: "./assets/projects/fwish-personal-ground-effect-craft/v0-early-geom-design-analysis.jpg",
            alt: "Early Geometric Design Analysis",
            description: "Initial geometric configurations and lifting line optimization analysis for early design phases. Done in Microsoft Excel"
          },
          {
            type: "image",
            src: "./assets/projects/fwish-personal-ground-effect-craft/v0-early-forcecoef-analysis.jpg",
            alt: "Early Static Flight Forces Analysis",
            description: "Aerodynamic forces analysis evaluating lift and drag behavior. Done in Microsoft Excel"
          },
          {
            type: "image",
            src: "./assets/projects/fwish-personal-ground-effect-craft/v0-moment-analysis-plot.jpg",
            alt: "Early Moment Analysis Plot",
            description: "Static pitching moments plots for early design layouts. Done in MATLAB"
          },
          {
            type: "image",
            src: "./assets/projects/fwish-personal-ground-effect-craft/v0-simulink-flight-dynamics.jpg",
            alt: "Simulink Flight Dynamics Model",
            description: "Six-degree-of-freedom flight dynamics model linking atmosphere, aerodynamics, front and rear propulsion, and equations of motion, used to simulate the craft's response to control inputs. Done in Simulink"
          }
        ]
      }
    ],
    tags: ["WIG Craft", "CFD", "Aerodynamics", "Simulink", "Dynamics", "MATLAB"],
  },
  "wing-opt": {
    label: "WORK IN PROGRESS",
    type: "OPT-01 / Computational Design",
    title: "Genetic Aerodynamic Design Optimisation",
    description:
      "A parametric aerodynamic optimisation engine that generates wing populations, evaluates each design through CFD analysis, and applies genetic evolution strategies to converge toward higher-performing aerodynamic geometries.",
    pins: null,
    telemetry: [
      { label: "GENERATIONS SIMULATED", value: "10" },
      { label: "POPULATION", value: "110" },
      { label: "SIMULATION CASES RAN", value: "550" }
    ],
    media: [
      {
        type: "album",
        label: "Best Design Geometries",
        images: [
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/best_design_iso.jpg",
            alt: "Best Design Isometric View",
            description: "Isometric view of the optimized wing design geometry."
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/best_design_top.jpg",
            alt: "Best Design Top View",
            description: "Top-down view of the optimized wing design geometry."
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/best_design_front.jpg",
            alt: "Best Design Front View",
            description: "Front view of the optimized wing design geometry."
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/best_design_side.jpg",
            alt: "Best Design Side View",
            description: "Side profile view of the optimized wing design geometry."
          }
        ]
      },
      {
        type: "album",
        label: "Performance Distribution of Population and Optimised Design",
        images: [
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/design_108_lifttodrag_distri.jpg",
            alt: "Lift-to-Drag Ratio Distribution of Population and Optimised Design",
            description: "Lift-to-drag ratio distribution comparing the genetic population wings against the optimized profiles."
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/design_108_liftcoef_distri.jpg",
            alt: "Lift Coefficient Distribution of Population and Optimised Design",
            description: "Lift coefficient distribution comparing the genetic population wings against the optimized profiles."
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/design_108_dragcoef_distri.jpg",
            alt: "Drag Coefficient Distribution of Population and Optimised Design",
            description: "Drag coefficient distribution comparing the genetic population wings against the optimized profiles."
          }
        ]
      },
      {
        type: "image",
        src: "./assets/projects/genetic-aerodynamic-optimisation/lift-drag-gen-to-gen-comparison.gif",
        alt: "Lift and Drag Results",
        description: "Generation-to-generation comparison of lift and drag coefficient values."
      },
      {
        type: "pdf",
        src: "./assets/projects/genetic-aerodynamic-optimisation/Genetics Aerodynamics Optimisation_Methodology.pdf",
        label: "Methodology Slides",
        description: "Design search methodology detailing the parametric CAD generation and genetic algorithm breeding loops.",
        showLogos: false,
        showSubtitle: false
      },
      {
        type: "album",
        label: "Evolution Generations Run",
        images: [
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/all_generations_contact_sheet.png",
            alt: "All Generations Evolution Run",
            description: "Consolidated contact sheet showing the geometry evolution of the wing population across all 10 generations."
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/genesis-batch_contact_sheet.png",
            alt: "Genesis Batch Population",
            description: "Genesis batch population members contact sheet showing initial unoptimized airfoil shapes."
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/generation_01_contact_sheet.png",
            alt: "Generation 1 Population",
            description: "Generation 1 population members contact sheet showing initial seed variations and geometric shapes."
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/generation_02_contact_sheet.png",
            alt: "Generation 2 Population",
            description: "Generation 2 population members contact sheet showcasing early crossover and selections."
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/generation_03_contact_sheet.png",
            alt: "Generation 3 Population",
            description: "Generation 3 population members contact sheet with early structural refinements."
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/generation_04_contact_sheet.png",
            alt: "Generation 4 Population",
            description: "Generation 4 population members contact sheet showing mutation variations."
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/generation_05_contact_sheet.png",
            alt: "Generation 5 Population",
            description: "Generation 5 population members contact sheet presenting midpoint optimization shapes."
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/generation_06_contact_sheet.png",
            alt: "Generation 6 Population",
            description: "Generation 6 population members contact sheet showcasing progressive aerodynamic convergence."
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/generation_07_contact_sheet.png",
            alt: "Generation 7 Population",
            description: "Generation 7 population members contact sheet showing refined wing profiles."
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/generation_08_contact_sheet.png",
            alt: "Generation 8 Population",
            description: "Generation 8 population members contact sheet presenting highly optimized geometries."
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/generation_09_contact_sheet.png",
            alt: "Generation 9 Population",
            description: "Generation 9 population members contact sheet showing advanced structural convergence."
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/generation_10_contact_sheet.png",
            alt: "Generation 10 Population (Final)",
            description: "Generation 10 population members contact sheet showing final optimized wing profiles."
          }
        ]
      },
      {
        type: "album",
        label: "Aerodynamic Simulations",
        images: [
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/p_contour_h.gif",
            alt: "Pressure Contours at 5 Different Heights",
            description: "CFD simulation of Gen 1, sample 1, showing pressure contours across 5 different heights in ground effect"
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/design_000_ground_m0p20_sim.jpg",
            alt: "Baseline Design CFD Simulation",
            description: "CFD simulation for the wing geometry of Gen 1, sample 1, at ground height of 0.20 meter."
          }
        ]
      },
      {
        type: "album",
        label: "Genesis Batch Generation",
        images: [
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/genesis-batch-population.jpg",
            alt: "10-Population Wing Variants Rendering",
            description: "Visualisation of the 10-population genesis batch wing designs generated concurrently inside the parametric CAD pipeline, demonstrating diverse geometric configurations before export to OpenFOAM for aerodynamic evaluation."
          },
          {
            type: "image",
            src: "./assets/projects/genetic-aerodynamic-optimisation/genesis-batch-generated-models-population.jpg",
            alt: "Genesis Batch Population Modelling in ForgeCAD",
            description: "Initial seed population generation of parameterized wing structures modeled inside ForgeCAD, presenting randomized variations of chord lengths, sweeps, and spanwise curvatures."
          }
        ]
      }
    ],
    tags: ["Evolutionary Model", "OpenFOAM", "ForgeCAD", "Claude Opus 4.7", "Codex GPT 5.5"],
    flowchart: {
      steps: [
        {
          active: false,
          title: "Genesis Batch Generation",
          description: "Define wing spline parameters, constraint bounds, and generate the baseline population using a randomized seed.",
          tag: "ForgeCAD",
          status: "COMPLETED"
        },
        {
          active: false,
          title: "Aerodynamic Simulation (CFD)",
          description: "Execute automated mesh generation and parallelized RANS CFD simulations in ground effect in OpenFOAM.",
          tag: "OpenFOAM",
          status: "COMPLETED"
        },
        {
          active: false,
          title: "Survivor Selection & Breeding",
          description: "Establish and validate the survival selection, crossover breeding, and mutation algorithms for genetic iteration.",
          tag: "Genetic Core",
          status: "COMPLETED"
        },
        {
          active: true,
          title: "Recursive Evolutionary Process",
          description: "Run the iterative evolutionary loop recursively, evaluating successive generations to optimize the lift-to-drag ratio.",
          tag: "Evolution Loop",
          subtext: "CURRENTLY RUNNING: Breeding and simulating generation populations. Observing convergence toward optimal curved profiles."
        },
        {
          active: false,
          title: "Analysis & Verification",
          description: "Extract the final optimized wing profile and perform validation runs to verify aerodynamic performance gains.",
          tag: "Validation",
          status: "UPCOMING"
        }
      ]
    }
  },
  "airframe-opt": {
    label: "STRUCTURE",
    type: "STR-01 / Composite Airframe",
    title: "Lightweight Structural Optimised UAV Airframe",
    description:
      "Redesigned a UAV airframe using structural optimisation workflows in ANSYS to reduce mass while maintaining stiffness under simulated loading conditions. The project combined FEA-driven iteration, topology optimisation, and prototype validation through physical testing.",
    telemetry: [
      { label: "KEY RESULT", value: "20% Structural Mass Reduction" },
    ],
    media: [
      {
        type: "video",
        src: "./assets/projects/lightweight-uav-airframe-structural-optimisation/structural-optimisation.mp4",
        alt: "Topology Structural Optimisation",
        description: "ANSYS topology optimisation workflow identifying low-stress regions for material reduction under simulated thrust loading conditions."
      },
      {
        type: "image",
        src: "./assets/projects/lightweight-uav-airframe-structural-optimisation/stress_sim.jpg",
        alt: "FEA Stress Validation",
        description: "Structural stress analysis validating load distribution and stiffness of the optimised airframe geometry under simulated operational loading."
      },
      {
        type: "image",
        src: "./assets/projects/lightweight-uav-airframe-structural-optimisation/parts.jpg",
        alt: "Optimised Centre Body and Arm Geometry",
        description: "Prototype parts produced from the topology optimisation workflow to evaluate structural layout and manufacturability."
      },
      {
        type: "video",
        src: "./assets/projects/lightweight-uav-airframe-structural-optimisation/thrust-loading-test.mp4",
        alt: "Dynamic Thrust Loading Test",
        description: "Prototype thrust-loading test performed to evaluate structural behaviour and frame stability under active propulsion conditions."
      }
    ],
    tags: ["FEA", "ANSYS", "Topology Optimization", "Resin Printing"],
  },
  "thrust-platform": {
    label: "PROPULSION",
    type: "DAQ-01 / Propulsion Testbed",
    title: "Propulsion Characterisation Platform",
    description:
      "Designed an experimental propulsion test platform to characterise thrust response and motor-arm time constants for 8520 coreless DC motors with 75 mm propellers. The platform integrated force sensing, DAQ streaming, and a custom analysis interface for automated throttle sweep testing.",
    pins: {
      top: { label: "DAQ SAMPLING", value: "13 Hz" },
      bottom: { label: "MAX THRUST CAP", value: "5.0 kgf" },
    },
    telemetry: [
      { label: "OBJECTIVE", value: "Automated Propulsion Sweep Testing" },
    ],
    media: [
      {
        type: "video",
        src: "./assets/projects/diy-thrust-characterisation-platform/thrust_test.mp4",
        alt: "Dynamic Propulsion Sweep Test",
        description: "Automated throttle sweep experiment used to characterise transient thrust response and propulsion behaviour across stepped operating conditions."
      },
      {
        type: "image",
        src: "./assets/projects/diy-thrust-characterisation-platform/ESC.jpg",
        alt: "Self-Built Electronic Speed Controller",
        description: "A self-built electronic speed controller (ESC) built to regulate and control the voltage input to the motor according to controller command signals."
      },
      {
        type: "image",
        src: "./assets/projects/diy-thrust-characterisation-platform/test_result.jpg",
        alt: "Propulsion Response Characterisation",
        description: "Experimental thrust response captured under incremental throttle commands, enabling transient response analysis and propulsion performance evaluation."
      },
      {
        type: "image",
        src: "./assets/projects/diy-thrust-characterisation-platform/hardwares.jpg",
        alt: "Integrated Propulsion Test Platform",
        description: "Fully assembled propulsion characterisation rig integrating force sensing, DAQ acquisition, and mounted motor-propulsion hardware."
      }
    ],
    tags: ["Arduino", "Python", "Data Aquisition", "Load Calibration"],
    propulsionDashboard: {
      metrics: [
        { label: "DAQ SAMPLING", value: "13 Hz" },
        { label: "FORCE SENSOR", value: "Load Cell" },
        { label: "MOTOR", value: "8520 Coreless DC" },
        { label: "PROPELLER", value: "75 mm" },
      ],
      readouts: [
        { label: "MAX THRUST", value: "33.547" },
        { label: "THRUST CURVE", value: "9.05 g/V" },
      ],
      data: [
        { throttle: 10, thrust: 0, tau: 0.71 },
        { throttle: 20, thrust: 3.803, tau: 0.612 },
        { throttle: 30, thrust: 8.076, tau: 0.489 },
        { throttle: 40, thrust: 11.929, tau: 0.464 },
        { throttle: 50, thrust: 15.673, tau: 0.488 },
        { throttle: 60, thrust: 18.949, tau: 0.342 },
        { throttle: 70, thrust: 22.052, tau: 0.312 },
        { throttle: 80, thrust: 25.168, tau: 0.381 },
        { throttle: 90, thrust: 27.825, tau: 0.298 },
        { throttle: 100, thrust: 33.547, tau: 0.315 },
      ],
    },
  },
};

const overlay = document.getElementById("project-modal-overlay");
const modal = document.getElementById("project-modal");
const closeBtn = document.getElementById("modal-close");

// Media Viewer Elements
const mediaViewerOverlay = document.getElementById("media-viewer-overlay");
const mediaViewerClose = document.getElementById("media-viewer-close");
const mediaViewerDisplay = document.getElementById("media-viewer-display");
const mediaViewerTitle = document.getElementById("media-viewer-title");
const mediaViewerDescription = document.getElementById("media-viewer-description");
const mediaViewerPrev = document.getElementById("media-viewer-prev");
const mediaViewerNext = document.getElementById("media-viewer-next");

let mediaViewerItems = [];
let mediaViewerIndex = 0;

/* ── Dialog focus management ──
   Each open overlay is pushed on a stack: focus moves into it, Tab is trapped in the
   topmost one, the page behind is made inert, and focus returns to the trigger on close. */
const siteShell = document.querySelector(".site-shell");
const dialogStack = [];
const FOCUSABLE = 'a[href], button:not([disabled]), video[controls], iframe, [tabindex]:not([tabindex="-1"])';

function openDialogFocus(overlayEl, initialFocus) {
  if (dialogStack.some((entry) => entry.overlay === overlayEl)) return;
  dialogStack.push({ overlay: overlayEl, returnFocus: document.activeElement });
  if (siteShell) siteShell.inert = true;
  (initialFocus || overlayEl).focus({ preventScroll: true });
}

function closeDialogFocus(overlayEl) {
  const index = dialogStack.findIndex((entry) => entry.overlay === overlayEl);
  if (index === -1) return;
  const [entry] = dialogStack.splice(index, 1);
  if (!dialogStack.length && siteShell) siteShell.inert = false;
  if (entry.returnFocus && entry.returnFocus !== document.body && document.contains(entry.returnFocus)) {
    entry.returnFocus.focus({ preventScroll: true });
  } else if (overlayEl.contains(document.activeElement)) {
    document.activeElement.blur();
  }
}

function trapDialogFocus(event) {
  const top = dialogStack[dialogStack.length - 1];
  if (!top) return;
  const focusables = [...top.overlay.querySelectorAll(FOCUSABLE)].filter(
    (el) => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden"
  );
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (!top.overlay.contains(document.activeElement)) {
    event.preventDefault();
    first.focus();
  } else if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

let modalSceneInstance = null;
let modalCamera = null;
let modalRenderer = null;
let modalAnimFrameId = null;
let modalGroup = null;
let modalExtraAnimation = null;
let modalAutoRotate = true;
let modalInteractionCleanup = null;

function sortNewestFirst(items) {
  // Undated items sort last instead of scrambling the order (NaN comparisons).
  const time = (item) => (item.date ? new Date(item.date).getTime() : -Infinity);
  return [...items].sort((a, b) => time(b) - time(a) || 0);
}

/* Lazy media. Images use loading="lazy"; <video> has no equivalent, so videos carry
   data-src and get their real src only as they near the viewport. */
function hydrateVideo(video) {
  if (!video?.dataset.src) return;
  video.src = video.dataset.src;
  delete video.dataset.src;
}

const lazyVideoObserver = new IntersectionObserver(
  (entries) => entries.forEach((entry) => {
    if (!entry.isIntersecting) return;
    lazyVideoObserver.unobserve(entry.target);
    hydrateVideo(entry.target);
  }),
  { rootMargin: "400px 0px" }
);

function observeLazyVideos(root) {
  root.querySelectorAll("video[data-src]").forEach((video) => lazyVideoObserver.observe(video));
}

observeLazyVideos(document);
new MutationObserver((records) => {
  records.forEach((record) => record.addedNodes.forEach((node) => {
    if (node.nodeType === 1) observeLazyVideos(node.parentElement || node);
  }));
}).observe(document.body, { childList: true, subtree: true });

// The photo roll slides sideways, where lazy images would pop in as they enter:
// load the whole strip together once it is near.
const photoRoll = document.querySelector(".photo-roll");
if (photoRoll) {
  new IntersectionObserver((entries, observer) => {
    if (!entries.some((entry) => entry.isIntersecting)) return;
    observer.disconnect();
    photoRoll.querySelectorAll("img").forEach((img) => { img.loading = "eager"; });
  }, { rootMargin: "400px 0px" }).observe(photoRoll);
}

function mediaElementMarkup(item, className = "") {
  const classAttr = className ? ` class="${className}"` : "";
  if (item?.type === "video") {
    const posterAttr = item.poster ? ` poster="${item.poster}"` : "";
    return `<video${classAttr} data-src="${item.src}"${posterAttr} muted loop playsinline preload="metadata"></video>`;
  }
  if (item?.type === "image") {
    return `<img${classAttr} src="${item.src}" alt="${item.title || ""}" loading="lazy" decoding="async">`;
  }
  return "";
}

function buildRingPlaceholder(label = "ARCHIVE EMPTY") {
  return `
    <div class="field-placeholder" aria-hidden="true">
      <span class="field-placeholder-ring ring-one"></span>
      <span class="field-placeholder-ring ring-two"></span>
      <strong>${label}</strong>
    </div>`;
}

function renderFieldNotes() {
  const grid = document.getElementById("field-notes-grid");
  if (!grid) return;

  grid.innerHTML = fieldNoteCategories
    .map((category, index) => {
      const items = sortNewestFirst(fieldNotes.filter((item) => item.category === category.id));
      const preview = items[0];
      const previewMarkup = preview ? mediaElementMarkup(preview, "note-preview-media") : buildRingPlaceholder("AWAITING MEDIA");
      const countLabel = `${items.length} ${items.length === 1 ? "ENTRY" : "ENTRIES"}`;
      return `
        <article class="note-card reveal" data-field-category="${category.id}" style="--i: ${index}" tabindex="0" role="button" aria-haspopup="dialog" aria-label="Open ${category.label} field notes, ${countLabel.toLowerCase()}">
          <div class="note-media" aria-hidden="true">
            ${previewMarkup}
            <div class="note-orbit"></div>
          </div>
          <div class="note-copy">
            <span>${category.label}</span>
            <h3>${category.description}</h3>
            <p><span class="note-count">${countLabel}</span><span class="card-arrow" aria-hidden="true">&rarr;</span></p>
          </div>
        </article>`;
    })
    .join("");

  grid.querySelectorAll(".reveal").forEach((element) => revealObserver.observe(element));
  grid.querySelectorAll(".note-card").forEach((card) => {
    const open = () => openFieldAlbum(card.dataset.fieldCategory);
    card.addEventListener("click", open);
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open();
      }
    });

    const video = card.querySelector("video");
    if (video && !prefersReducedMotion) {
      card.addEventListener("mouseenter", () => video.play().catch(() => { }));
      card.addEventListener("mouseleave", () => {
        video.pause();
        video.currentTime = 0;
      });
    }
  });
}

function initModalScene(projectId) {
  cleanupModalScene();

  if (projectData[projectId]?.flightTimeline || projectData[projectId]?.propulsionDashboard) return;

  const canvas = document.querySelector("#modalScene");
  if (!canvas) return;

  let lastTime = performance.now();

  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  modalRenderer = renderer;

  const scene = new THREE.Scene();
  modalSceneInstance = scene;

  const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
  camera.position.set(0, 1.2, 5.5);
  modalCamera = camera;

  const group = new THREE.Group();
  scene.add(group);
  modalGroup = group;

  const rose = new THREE.Color("#f4b6c2");
  const graphite = new THREE.Color("#1a2233");
  const orange = new THREE.Color("#f97316");

  const bodyMaterial = new THREE.MeshStandardMaterial({
    color: graphite,
    metalness: 0.8,
    roughness: 0.3,
  });

  const accentMaterial = new THREE.MeshStandardMaterial({
    color: rose,
    metalness: 0.7,
    roughness: 0.2,
    emissive: new THREE.Color("#2c111a"),
    emissiveIntensity: 0.2,
  });

  const keyLight = new THREE.PointLight("#f8cad4", 3, 15);
  keyLight.position.set(3, 3, 4);
  scene.add(keyLight);

  const fillLight = new THREE.DirectionalLight("#94a3b8", 1.2);
  fillLight.position.set(-3, 1, 3);
  scene.add(fillLight);
  scene.add(new THREE.AmbientLight("#ffffff", 0.45));

  const modelConfig = projectData[projectId]?.model;
  if (modelConfig) {
    modalAutoRotate = false;
    const modelGroup = new THREE.Group();
    modelGroup.position.set(...modelConfig.position);
    modelGroup.rotation.set(...modelConfig.rotation);
    group.add(modelGroup);

    const loader = new GLTFLoader();
    const pinkModelMaterial = new THREE.MeshStandardMaterial({
      color: rose,
      metalness: 0.42,
      roughness: 0.36,
      emissive: new THREE.Color("#35131e"),
      emissiveIntensity: 0.22,
    });

    const loadStatus = trackModelLoad();
    loader.load(
      modelConfig.src,
      (gltf) => {
        loadStatus.done();
        const model = gltf.scene;
        let meshCount = 0;
        model.traverse((object) => {
          if (object.isMesh) {
            meshCount += 1;
            object.material = pinkModelMaterial;
            object.castShadow = true;
            object.receiveShadow = true;
          }
        });

        if (!meshCount) {
          console.warn(`GLB model for ${projectId} loaded with no mesh content.`);
        }

        const box = new THREE.Box3().setFromObject(model);
        const center = box.getCenter(new THREE.Vector3());
        const size = box.getSize(new THREE.Vector3());
        const maxDimension = Math.max(size.x, size.y, size.z) || 1;
        const scaleFactor = (modelConfig.scale || 2.25) / maxDimension;
        model.scale.setScalar(scaleFactor);
        model.position.copy(center).multiplyScalar(-scaleFactor);
        modelGroup.add(model);
      },
      loadStatus.progress,
      (error) => {
        loadStatus.fail();
        console.warn(`Unable to load GLB model for ${projectId}:`, error);
        if (projectId === "fwish-gev") {
          const fuselage = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.18, 1.8, 20), pinkModelMaterial);
          fuselage.rotation.z = Math.PI / 2;
          const wing = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.035, 2.4), pinkModelMaterial);
          wing.position.x = 0.08;
          const tail = new THREE.Mesh(new THREE.BoxGeometry(0.25, 0.28, 0.04), pinkModelMaterial);
          tail.position.set(-0.72, 0.16, 0);
          modelGroup.add(fuselage, wing, tail);
        }
      }
    );

    camera.position.set(...modelConfig.camera);

    let isDragging = false;
    let previousX = 0;
    let previousY = 0;
    const baseZoom = modelConfig.camera[2];
    const minZoom = baseZoom / 2;
    const maxZoom = baseZoom / 0.7;

    const onPointerDown = (event) => {
      isDragging = true;
      previousX = event.clientX;
      previousY = event.clientY;
      canvas.setPointerCapture?.(event.pointerId);
    };

    const onPointerMove = (event) => {
      if (!isDragging) return;
      const deltaX = event.clientX - previousX;
      const deltaY = event.clientY - previousY;
      previousX = event.clientX;
      previousY = event.clientY;
      modelGroup.rotation.y += deltaX * 0.008;
      modelGroup.rotation.x += deltaY * 0.008;
    };

    const stopDragging = (event) => {
      isDragging = false;
      if (event?.pointerId !== undefined) canvas.releasePointerCapture?.(event.pointerId);
    };

    const onWheel = (event) => {
      event.preventDefault();
      const nextZ = camera.position.z + Math.sign(event.deltaY) * 0.32;
      camera.position.z = Math.max(minZoom, Math.min(maxZoom, nextZ));
      camera.updateProjectionMatrix();
    };

    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", stopDragging);
    canvas.addEventListener("pointerleave", stopDragging);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    modalInteractionCleanup = () => {
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", stopDragging);
      canvas.removeEventListener("pointerleave", stopDragging);
      canvas.removeEventListener("wheel", onWheel);
    };

  } else if (projectId === "drone-scratch") {
    // 3D Quadcopter Drone
    const droneGroup = new THREE.Group();
    group.add(droneGroup);

    // Center body
    const body = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.15, 0.6), bodyMaterial);
    droneGroup.add(body);

    // Diagonal arms (X shape)
    const arm1 = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 1.4, 8), bodyMaterial);
    arm1.rotation.x = Math.PI / 2;
    arm1.rotation.y = Math.PI / 4;
    droneGroup.add(arm1);

    const arm2 = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 1.4, 8), bodyMaterial);
    arm2.rotation.x = Math.PI / 2;
    arm2.rotation.y = -Math.PI / 4;
    droneGroup.add(arm2);

    // Motors & Propellers
    const propGroupArray = [];
    const motorPositions = [
      { x: 0.49, z: 0.49 },
      { x: -0.49, z: 0.49 },
      { x: 0.49, z: -0.49 },
      { x: -0.49, z: -0.49 },
    ];

    motorPositions.forEach((pos) => {
      // Motor mount
      const motor = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.18, 8), accentMaterial);
      motor.position.set(pos.x, 0.1, pos.z);
      droneGroup.add(motor);

      // Propeller pivot group
      const propGroup = new THREE.Group();
      propGroup.position.set(pos.x, 0.2, pos.z);

      // Propeller blades
      const blade = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.015, 0.04), accentMaterial);
      propGroup.add(blade);

      droneGroup.add(propGroup);
      propGroupArray.push(propGroup);
    });

    droneGroup.rotation.x = 0.15;
    droneGroup.rotation.z = -0.08;

    modalExtraAnimation = (seconds) => {
      // Hovering motion
      droneGroup.position.y = Math.sin(seconds * 3.5) * 0.12;
      droneGroup.rotation.y = seconds * 0.15;

      // Spin propellers
      propGroupArray.forEach((prop, idx) => {
        const dir = idx % 2 === 0 ? 1 : -1;
        prop.rotation.y += dir * 0.85;
      });
    };

  } else if (false && projectId === "fwish-gev") {
    // 3D Ground Effect Vehicle (Ekranoplan)
    const gevGroup = new THREE.Group();
    group.add(gevGroup);

    // Fuselage
    const fuselage = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.15, 1.4, 12), bodyMaterial);
    fuselage.rotation.z = Math.PI / 2;
    gevGroup.add(fuselage);

    // Wings
    const wings = new THREE.Mesh(new THREE.BoxGeometry(0.35, 0.04, 1.6), bodyMaterial);
    wings.position.set(0.1, 0, 0);
    gevGroup.add(wings);

    // Tail fin (vertical)
    const fin = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.36, 0.03), bodyMaterial);
    fin.position.set(-0.55, 0.2, 0);
    gevGroup.add(fin);

    // Tailplane (horizontal)
    const tailplane = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.03, 0.5), bodyMaterial);
    tailplane.position.set(-0.55, 0.38, 0);
    gevGroup.add(tailplane);

    // Wingtip floats
    [-0.8, 0.8].forEach((zSide) => {
      const float = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.04, 0.3, 8), accentMaterial);
      float.rotation.z = Math.PI / 2;
      float.position.set(0.1, -0.08, zSide);
      gevGroup.add(float);
    });

    // Nose prop
    const nosePropGroup = new THREE.Group();
    nosePropGroup.position.set(0.72, 0, 0);
    const blades = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.36, 0.04), accentMaterial);
    nosePropGroup.add(blades);
    gevGroup.add(nosePropGroup);

    // Infinite moving ground grid
    const lineMat = new THREE.LineBasicMaterial({
      color: rose,
      transparent: true,
      opacity: 0.18,
    });
    const grid = new THREE.GridHelper(10, 10, lineMat.color, lineMat.color);
    grid.position.y = -0.75;
    group.add(grid);

    gevGroup.rotation.y = -Math.PI / 5;
    gevGroup.rotation.x = 0.08;

    modalExtraAnimation = (seconds) => {
      // Gentle floating in ground effect
      gevGroup.position.y = 0.05 + Math.sin(seconds * 2.8) * 0.04;
      gevGroup.rotation.z = Math.sin(seconds * 1.5) * 0.03;
      gevGroup.rotation.x = 0.08 + Math.cos(seconds * 2.2) * 0.02;

      // Spin propeller
      nosePropGroup.rotation.x += 0.95;

      // Infinite backward ground movement (seamless texture translation)
      grid.position.x = -(seconds * 2.2) % 1.0;
    };

  } else if (false && projectId === "wing-opt") {
    // 3D Airfoil & Wind Tunnel Flow Simulation
    const wingGroup = new THREE.Group();
    group.add(wingGroup);

    const wingMat = new THREE.MeshStandardMaterial({
      color: graphite,
      metalness: 0.6,
      roughness: 0.4,
      transparent: true,
      opacity: 0.85
    });

    // Main wing segment
    const wingSkin = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.08, 1.2), wingMat);
    wingSkin.rotation.y = Math.PI / 12;
    wingSkin.rotation.z = 0.15; // Angle of attack
    wingGroup.add(wingSkin);

    // Outline ribs
    const ribGeom = new THREE.BoxGeometry(1.32, 0.09, 0.02);
    [-0.5, -0.25, 0, 0.25, 0.5].forEach((zPos) => {
      const rib = new THREE.Mesh(ribGeom, accentMaterial);
      rib.position.set(0, 0, zPos);
      rib.rotation.y = Math.PI / 12;
      rib.rotation.z = 0.15;
      wingGroup.add(rib);
    });

    // Particle flow
    const particleCount = 45;
    const positions = new Float32Array(particleCount * 3);
    const particleData = [];

    for (let i = 0; i < particleCount; i++) {
      const x = -2.5 + Math.random() * 5;
      const z = (Math.random() - 0.5) * 1.4;
      const isTop = Math.random() > 0.45;
      const yOffset = isTop ? 0.06 + Math.random() * 0.15 : -0.06 - Math.random() * 0.12;

      positions[i * 3] = x;
      positions[i * 3 + 1] = yOffset;
      positions[i * 3 + 2] = z;

      particleData.push({
        x: x,
        z: z,
        yOffset: yOffset,
        isTop: isTop,
        speed: 0.04 + Math.random() * 0.03
      });
    }

    const particlesGeom = new THREE.BufferGeometry();
    particlesGeom.setAttribute("position", new THREE.BufferAttribute(positions, 3));

    const particleMat = new THREE.PointsMaterial({
      color: rose,
      size: 0.065,
      transparent: true,
      opacity: 0.65,
      blending: THREE.AdditiveBlending
    });

    const flowParticles = new THREE.Points(particlesGeom, particleMat);
    group.add(flowParticles);

    modalExtraAnimation = (seconds) => {
      wingGroup.rotation.y = Math.sin(seconds * 0.6) * 0.18;

      const posArr = flowParticles.geometry.attributes.position.array;
      for (let i = 0; i < particleCount; i++) {
        const pd = particleData[i];
        pd.x += pd.speed;

        if (pd.x > 2.5) {
          pd.x = -2.5;
          pd.z = (Math.random() - 0.5) * 1.4;
        }

        posArr[i * 3] = pd.x;

        const bendIntensity = pd.isTop ? 0.28 : -0.15;
        const widthFactor = 2.8;
        const curve = bendIntensity * Math.exp(-widthFactor * pd.x * pd.x);

        posArr[i * 3 + 1] = pd.yOffset + curve;
        posArr[i * 3 + 2] = pd.z;
      }
      flowParticles.geometry.attributes.position.needsUpdate = true;
    };

  } else if (projectId === "airframe-opt" || projectId === "fwish-gev") {
    const isFwishModel = projectId === "fwish-gev";
    modalAutoRotate = false;
    const frameGroup = new THREE.Group();
    frameGroup.position.set(0, -0.05, 0);
    group.add(frameGroup);

    let springPosition = 0.0;
    let springVelocity = 0.0;
    let dragSpeedAccum = 0.0;

    const airframeUniforms = {
      uBendFactor: { value: 0.0 }
    };

    const loader = new GLTFLoader();
    const pinkModelMaterial = new THREE.MeshStandardMaterial({
      color: rose,
      metalness: 0.42,
      roughness: 0.36,
      emissive: new THREE.Color("#35131e"),
      emissiveIntensity: 0.22,
    });

    const airframeMaterial = new THREE.MeshStandardMaterial({
      color: rose,
      metalness: 0.42,
      roughness: 0.36,
      emissive: new THREE.Color("#35131e"),
      emissiveIntensity: 0.22,
    });

    airframeMaterial.onBeforeCompile = (shader) => {
      shader.uniforms.uBendFactor = airframeUniforms.uBendFactor;

      shader.vertexShader = shader.vertexShader.replace(
        '#include <common>',
        `#include <common>
        uniform float uBendFactor;
        varying vec3 vLocalPosition;`
      );

      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vLocalPosition = position;
        float distSq = position.x * position.x + position.z * position.z;
        transformed.y += uBendFactor * distSq * 0.15;`
      );
    };

    const loadStatus = trackModelLoad();
    loader.load(
      isFwishModel
        ? "./assets/projects/fwish-personal-ground-effect-craft/Model_V0.2a.glb"
        : "./assets/projects/lightweight-uav-airframe-structural-optimisation/diy-drone-airframe-v2.glb",
      (gltf) => {
        loadStatus.done();
        const model = gltf.scene;
        model.traverse((object) => {
          if (object.isMesh) {
            object.material = isFwishModel ? pinkModelMaterial : airframeMaterial;
            object.castShadow = true;
            object.receiveShadow = true;
          }
        });

        const box = new THREE.Box3().setFromObject(model);
        const center = box.getCenter(new THREE.Vector3());
        const size = box.getSize(new THREE.Vector3());
        const maxDimension = Math.max(size.x, size.y, size.z) || 1;
        const isMobile = window.innerWidth <= 980;
        const scaleFactor = (2.35 * (isMobile ? 1.5 : 1.0)) / maxDimension;
        model.scale.setScalar(scaleFactor);
        model.position.copy(center).multiplyScalar(-scaleFactor);
        frameGroup.add(model);
      },
      loadStatus.progress,
      (error) => {
        loadStatus.fail();
        console.warn(`Unable to load ${isFwishModel ? "FWISH" : "airframe"} GLB model:`, error);
      }
    );

    const order = isFwishModel ? "YXZ" : "ZXY";

    const q0 = isFwishModel
      ? new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, -Math.PI / 2, order))
      : new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI / 4, 0, Math.PI, order));

    const qDefault = isFwishModel
      ? q0.clone().multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(0, -Math.PI / 4, (135 * Math.PI) / 180, order)))
      : q0.clone();

    frameGroup.quaternion.copy(qDefault);
    camera.position.set(0, 0.15, 6.875);

    let isDragging = false;
    let previousX = 0;
    let previousY = 0;
    let startPointerX = 0;
    let startPointerY = 0;
    const minZoom = 5.5 / 2;
    const maxZoom = 5.5 / 0.7;

    const qTarget = qDefault.clone();

    const snapTo45 = (angle) => {
      const step = Math.PI / 4; // 45 degrees in radians
      return Math.round(angle / step) * step;
    };

    const activePointers = new Map();
    let initialDist = 0;
    let initialZoomZ = 0;
    let lastTap = 0;
    let zoomTargetZ = camera.position.z;

    const onPointerDown = (event) => {
      activePointers.set(event.pointerId, event);
      canvas.setPointerCapture?.(event.pointerId);

      startPointerX = event.clientX;
      startPointerY = event.clientY;

      const now = Date.now();
      if (activePointers.size === 1) {
        if (now - lastTap < 300) {
          // Double-tap zoom toggle
          const defaultZ = 6.875;
          const zoomedZ = defaultZ / 2;
          const currentZ = camera.position.z;
          zoomTargetZ = Math.abs(currentZ - zoomedZ) < Math.abs(currentZ - defaultZ) ? defaultZ : zoomedZ;
        } else {
          isDragging = true;
          previousX = event.clientX;
          previousY = event.clientY;
        }
        lastTap = now;
      } else if (activePointers.size === 2) {
        isDragging = false;
        const pointers = Array.from(activePointers.values());
        initialDist = Math.hypot(pointers[0].clientX - pointers[1].clientX, pointers[0].clientY - pointers[1].clientY);
        initialZoomZ = camera.position.z;
      }
    };

    const onPointerMove = (event) => {
      if (activePointers.has(event.pointerId)) {
        activePointers.set(event.pointerId, event);
      }

      if (activePointers.size === 1 && isDragging) {
        const deltaX = event.clientX - previousX;
        const deltaY = event.clientY - previousY;
        previousX = event.clientX;
        previousY = event.clientY;

        if (!isFwishModel) {
          const currentDragSpeed = Math.hypot(deltaX, deltaY);
          dragSpeedAccum += (currentDragSpeed - dragSpeedAccum) * 0.25;
        }

        const deltaPitch = deltaY * 0.008;
        const deltaYaw = deltaX * 0.008;

        const qDiff = new THREE.Quaternion().setFromEuler(new THREE.Euler(deltaPitch, deltaYaw, 0, 'YXZ'));
        frameGroup.quaternion.premultiply(qDiff);
        qTarget.copy(frameGroup.quaternion);
      } else if (activePointers.size === 2) {
        const pointers = Array.from(activePointers.values());
        const dist = Math.hypot(pointers[0].clientX - pointers[1].clientX, pointers[0].clientY - pointers[1].clientY);
        if (initialDist > 0 && dist > 0) {
          const ratio = initialDist / dist;
          const nextZ = initialZoomZ * ratio;
          camera.position.z = Math.max(minZoom, Math.min(maxZoom, nextZ));
          zoomTargetZ = camera.position.z;
          camera.updateProjectionMatrix();
        }
      }
    };

    const stopDragging = (event) => {
      const wasDragging = isDragging;
      activePointers.delete(event.pointerId);
      if (event?.pointerId !== undefined) {
        canvas.releasePointerCapture?.(event.pointerId);
      }

      if (activePointers.size < 2) {
        initialDist = 0;
      }

      if (activePointers.size === 0) {
        if (wasDragging) {
          isDragging = false;

          const q0Inv = q0.clone().invert();
          const qRel = q0Inv.clone().multiply(frameGroup.quaternion);
          const eulerRel = new THREE.Euler().setFromQuaternion(qRel, order);

          const snappedX = snapTo45(eulerRel.x);
          const snappedY = snapTo45(eulerRel.y);
          const snappedZ = snapTo45(eulerRel.z);

          const targetEuler = new THREE.Euler(snappedX, snappedY, snappedZ, order);
          const qTargetRel = new THREE.Quaternion().setFromEuler(targetEuler);
          qTarget.copy(q0.clone().multiply(qTargetRel));
        } else {
          // Check for tap event to trigger elasticity physics
          const dist = Math.hypot(event.clientX - startPointerX, event.clientY - startPointerY);
          if (dist < 5) {
            const rect = canvas.getBoundingClientRect();
            const x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
            const y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

            const raycaster = new THREE.Raycaster();
            raycaster.setFromCamera(new THREE.Vector2(x, y), camera);
            const intersects = raycaster.intersectObjects(frameGroup.children, true);

            if (intersects.length > 0 && !isFwishModel) {
              springVelocity = -12.0; // Apply tap impulse to the spring
            }
          }
        }
      } else if (activePointers.size === 1) {
        isDragging = true;
        const remaining = activePointers.values().next().value;
        previousX = remaining.clientX;
        previousY = remaining.clientY;
      }
    };

    const onWheel = (event) => {
      event.preventDefault();
      const nextZ = camera.position.z + Math.sign(event.deltaY) * 0.32;
      camera.position.z = Math.max(minZoom, Math.min(maxZoom, nextZ));
      zoomTargetZ = camera.position.z;
      camera.updateProjectionMatrix();
    };

    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", stopDragging);
    canvas.addEventListener("pointerleave", stopDragging);
    canvas.addEventListener("wheel", onWheel, { passive: false });

    const pinTop = document.getElementById("modal-pin-top");
    if (pinTop) pinTop.style.display = isFwishModel ? "" : "none";

    modalExtraAnimation = (seconds, dt) => {
      if (!isDragging && activePointers.size === 0) {
        frameGroup.quaternion.slerp(qTarget, 0.12);
      }

      if (Math.abs(camera.position.z - zoomTargetZ) > 0.001) {
        camera.position.z += (zoomTargetZ - camera.position.z) * 0.15;
        camera.updateProjectionMatrix();
      }

      // Update spring physics for elasticity animation
      if (!isFwishModel) {
        if (!isDragging) {
          dragSpeedAccum += (0.0 - dragSpeedAccum) * 0.15;
        }

        const dragForce = -dragSpeedAccum * 2.0;

        const stiffness = 160.0;
        const damping = 9.0;
        const acceleration = -stiffness * springPosition - damping * springVelocity + dragForce;
        springVelocity += acceleration * dt;
        springPosition += springVelocity * dt;

        airframeUniforms.uBendFactor.value = springPosition;
      }

      const q0Inv = q0.clone().invert();
      const qRel = q0Inv.clone().multiply(frameGroup.quaternion);
      const eulerRel = new THREE.Euler().setFromQuaternion(qRel, order);

      const toDegrees = (rad) => {
        let deg = Math.round((rad * 180) / Math.PI) % 360;
        if (deg < -180) deg += 360;
        if (deg > 180) deg -= 360;
        return deg;
      };

      let pitchVal, rollVal, yawVal;
      if (isFwishModel) {
        pitchVal = -toDegrees(eulerRel.x);
        rollVal = toDegrees(eulerRel.y);
        yawVal = toDegrees(eulerRel.z);
      } else {
        pitchVal = toDegrees(eulerRel.x);
        rollVal = toDegrees(eulerRel.z);
        yawVal = toDegrees(eulerRel.y);
      }

      if (pinTop && isFwishModel) {
        pinTop.innerHTML = `
          <div class="orientation-telemetry">
            <div class="telemetry-header">
              <span>TELEMETRY</span>
            </div>
            <div class="telemetry-row">
              <span>PITCH</span>
              <strong>${pitchVal}°</strong>
            </div>
            <div class="telemetry-row">
              <span>ROLL</span>
              <strong>${rollVal}°</strong>
            </div>
            <div class="telemetry-row">
              <span>YAW</span>
              <strong>${yawVal}°</strong>
            </div>
          </div>
        `;
      }
    };

    modalInteractionCleanup = () => {
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", stopDragging);
      canvas.removeEventListener("pointerleave", stopDragging);
      canvas.removeEventListener("wheel", onWheel);
      if (pinTop) {
        pinTop.style.display = "none";
        pinTop.innerHTML = `
          <span id="modal-pin-top-label"></span>
          <strong id="modal-pin-top-value"></strong>
        `;
      }
    };

  } else if (projectId === "thrust-platform") {
    // 3D Propulsion Thrust Stand
    const standGroup = new THREE.Group();
    group.add(standGroup);

    // Base rails (dual horizontal rods representing calibration stand structure)
    const baseRail1 = new THREE.Mesh(new THREE.BoxGeometry(2.0, 0.08, 0.08), bodyMaterial);
    baseRail1.position.set(0, -0.4, 0.15);
    standGroup.add(baseRail1);

    const baseRail2 = new THREE.Mesh(new THREE.BoxGeometry(2.0, 0.08, 0.08), bodyMaterial);
    baseRail2.position.set(0, -0.4, -0.15);
    standGroup.add(baseRail2);

    // Vertical mounting bracket / load cell adapter
    const bracket = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 0.7, 12), bodyMaterial);
    bracket.position.set(0.3, -0.05, 0);
    standGroup.add(bracket);

    // Brushless Motor cylinder mount
    const motor = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 0.22, 16), accentMaterial);
    motor.position.set(0.3, 0.35, 0);
    standGroup.add(motor);

    // Calibration weights / sensors (small boxes at the other side of base to represent DAQ/Load Cell)
    const daqBox = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.28, 0.28), bodyMaterial);
    daqBox.position.set(-0.6, -0.22, 0);
    standGroup.add(daqBox);

    // Propeller pivot and blades
    const propGroup = new THREE.Group();
    propGroup.position.set(0.3, 0.48, 0);
    standGroup.add(propGroup);

    const propHub = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.08, 12), accentMaterial);
    propHub.position.set(0, 0, 0);
    propGroup.add(propHub);

    const blade = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.02, 0.08), accentMaterial);
    blade.position.set(0, 0.04, 0);
    propGroup.add(blade);

    // Force/Thrust vector line (high-tech arrow showing dynamic calibration thrust)
    const arrowGeom = new THREE.CylinderGeometry(0, 0.06, 0.18, 8);
    const arrow = new THREE.Mesh(arrowGeom, accentMaterial);
    arrow.position.set(0.3, 0.95, 0);
    standGroup.add(arrow);

    const lineMat = new THREE.LineDashedMaterial({
      color: rose,
      dashSize: 0.1,
      gapSize: 0.08
    });
    const lineGeom = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0.3, 0.48, 0),
      new THREE.Vector3(0.3, 0.9, 0)
    ]);
    const forceLine = new THREE.Line(lineGeom, lineMat);
    forceLine.computeLineDistances();
    standGroup.add(forceLine);

    standGroup.rotation.y = -Math.PI / 6;
    standGroup.rotation.x = 0.1;

    modalExtraAnimation = (seconds) => {
      // Spinning propeller (representing test throttle sweeps)
      const throttleCycle = 0.5 + 0.5 * Math.sin(seconds * 1.5);
      propGroup.rotation.y += throttleCycle * 0.9;

      // Scale thrust vector line and pulse arrow height to show dynamic force sweeps
      arrow.position.y = 0.6 + throttleCycle * 0.4;
      arrow.scale.setScalar(0.4 + throttleCycle * 0.6);

      const newPoints = [
        new THREE.Vector3(0.3, 0.48, 0),
        new THREE.Vector3(0.3, 0.55 + throttleCycle * 0.4, 0)
      ];
      forceLine.geometry.setFromPoints(newPoints);
      forceLine.computeLineDistances();
    };
  }

  function resize() {
    if (!modalRenderer || !modalCamera || !canvas) return;
    const { width, height } = canvas.getBoundingClientRect();
    modalRenderer.setSize(width, height, false);
    modalCamera.aspect = width / height;
    modalCamera.updateProjectionMatrix();
  }

  function animate(time = 0) {
    if (!modalSceneInstance || !modalRenderer || !modalCamera) return;
    const seconds = time * 0.001;

    const now = performance.now();
    const dt = Math.min((now - lastTime) * 0.001, 0.1);
    lastTime = now;

    if (modalGroup && modalAutoRotate) {
      modalGroup.rotation.y = seconds * 0.1;
    }

    if (modalExtraAnimation) {
      modalExtraAnimation(seconds, dt);
    }

    modalRenderer.render(modalSceneInstance, modalCamera);

    if (!prefersReducedMotion) {
      modalAnimFrameId = requestAnimationFrame(animate);
    }
  }

  resize();
  animate();
  modalAnimate = animate;

  canvas._resizeHandler = resize;
  window.addEventListener("resize", resize);
}

// Status line over the 3D view while its model downloads (the models are 9-16 MB).
let modelLoadId = 0;
function trackModelLoad() {
  const id = ++modelLoadId;
  const frame = document.getElementById("modal-visual-frame");
  frame.querySelector(".model-status")?.remove();
  const status = document.createElement("p");
  status.className = "model-status";
  status.setAttribute("role", "status");
  status.textContent = "Loading 3D model";
  const count = document.createElement("span");
  count.setAttribute("aria-hidden", "true");
  status.appendChild(count);
  frame.appendChild(status);
  return {
    progress(event) {
      if (id !== modelLoadId) return;
      count.textContent = event.lengthComputable && event.total
        ? ` ${Math.min(100, Math.round((event.loaded / event.total) * 100))}%`
        : ` ${(event.loaded / 1e6).toFixed(1)} MB`;
    },
    done() {
      if (id === modelLoadId) status.remove();
    },
    fail() {
      if (id === modelLoadId) status.textContent = "The 3D model couldn't be loaded.";
    },
  };
}

let modalAnimate = null;
let pendingModalScene = null;

function pauseModalScene() {
  if (modalAnimFrameId) cancelAnimationFrame(modalAnimFrameId);
  modalAnimFrameId = null;
}

function resumeModalScene() {
  if (!modalAnimate || modalAnimFrameId) return;
  modalAnimFrameId = requestAnimationFrame(modalAnimate);
}

function cleanupModalScene() {
  pendingModalScene = null;
  modalAnimate = null;
  modelLoadId += 1;
  document.querySelector(".model-status")?.remove();
  if (modalInteractionCleanup) {
    modalInteractionCleanup();
    modalInteractionCleanup = null;
  }

  if (modalAnimFrameId) {
    cancelAnimationFrame(modalAnimFrameId);
    modalAnimFrameId = null;
  }

  const canvas = document.querySelector("#modalScene");
  if (canvas && canvas._resizeHandler) {
    window.removeEventListener("resize", canvas._resizeHandler);
    canvas._resizeHandler = null;
  }

  if (modalSceneInstance) {
    modalSceneInstance.traverse((object) => {
      if (object.geometry) object.geometry.dispose();
      if (object.material) {
        if (Array.isArray(object.material)) {
          object.material.forEach((mat) => mat.dispose());
        } else {
          object.material.dispose();
        }
      }
    });
    modalSceneInstance = null;
  }

  if (modalRenderer) {
    modalRenderer.dispose();
    modalRenderer = null;
  }

  modalCamera = null;
  modalGroup = null;
  modalExtraAnimation = null;
  modalAutoRotate = true;
}

function buildPropulsionChart(data) {
  const width = 440;
  const height = 220;
  const pad = { top: 16, right: 18, bottom: 32, left: 42 };
  const plotWidth = width - pad.left - pad.right;
  const plotHeight = height - pad.top - pad.bottom;
  const minThrottle = Math.min(...data.map((point) => point.throttle));
  const maxThrottle = Math.max(...data.map((point) => point.throttle));
  const charts = [
    { key: "thrust", label: "Thrust", unit: "g", min: 0, max: 35, color: "#F4B6C2", ticks: [0, 10, 20, 30] },
    { key: "tau", label: "Time constant", unit: "s", min: 0.25, max: 0.75, color: "#94A3B8", ticks: [0.25, 0.4, 0.55, 0.7] },
  ];

  const pathFor = (chart) =>
    data
      .map((point, index) => {
        const x = pad.left + ((point.throttle - minThrottle) / (maxThrottle - minThrottle)) * plotWidth;
        const y = pad.top + plotHeight - ((point[chart.key] - chart.min) / (chart.max - chart.min)) * plotHeight;
        return `${index === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`;
      })
      .join(" ");

  const gridLines = Array.from({ length: 5 }, (_, index) => {
    const y = pad.top + (plotHeight / 4) * index;
    return `<line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" />`;
  }).join("");

  const verticalLines = Array.from({ length: 7 }, (_, index) => {
    const x = pad.left + (plotWidth / 6) * index;
    return `<line x1="${x}" y1="${pad.top}" x2="${x}" y2="${height - pad.bottom}" />`;
  }).join("");
  const xTicks = [10, 25, 50, 75, 100]
    .map((tick) => {
      const x = pad.left + ((tick - minThrottle) / (maxThrottle - minThrottle)) * plotWidth;
      return `
        <line class="axis-tick" x1="${x}" y1="${height - pad.bottom}" x2="${x}" y2="${height - pad.bottom + 4}" />
        <text x="${x}" y="${height - pad.bottom + 15}" text-anchor="middle">${tick}</text>`;
    })
    .join("");

  return charts
    .map((chart, index) => {
      const yTicks = chart.ticks
        .map((tick) => {
          const y = pad.top + plotHeight - ((tick - chart.min) / (chart.max - chart.min)) * plotHeight;
          const label = Number.isInteger(tick) ? tick : tick.toFixed(2).replace(/0$/, "");
          return `
            <line class="axis-tick" x1="${pad.left - 4}" y1="${y}" x2="${pad.left}" y2="${y}" />
            <text x="${pad.left - 8}" y="${y + 3}" text-anchor="end">${label}</text>`;
        })
        .join("");

      return `
        <div class="propulsion-mini-chart">
          <div class="mini-chart-label"><i style="background:${chart.color}"></i>${chart.label} <span>${chart.unit}</span></div>
          <svg class="propulsion-chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${chart.label} throttle sweep chart">
            <g class="chart-grid">${gridLines}${verticalLines}</g>
            <g class="chart-axis">
              <line x1="${pad.left}" y1="${height - pad.bottom}" x2="${width - pad.right}" y2="${height - pad.bottom}" />
              <line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${height - pad.bottom}" />
              ${xTicks}
              ${yTicks}
              <text class="axis-title" x="${width / 2}" y="${height - 7}" text-anchor="middle">Throttle command</text>
              <text class="axis-title" x="12" y="${height / 2}" text-anchor="middle" transform="rotate(-90 12 ${height / 2})">${chart.label} (${chart.unit})</text>
            </g>
            <path class="chart-trace trace-${chart.key}" style="--trace-index: ${index}" d="${pathFor(chart)}" />
          </svg>
        </div>`;
    })
    .join("");
}

function openModal(projectId) {
  // Pause all card videos when opening modal
  document.querySelectorAll("video.card-video").forEach((vid) => vid.pause());

  const data = projectData[projectId];
  if (!data) {
    console.warn(`Project data not found for ID: "${projectId}". If you are seeing old project IDs, please perform a hard refresh (Ctrl+F5 or Cmd+Shift+R) to clear your browser's cache.`);
    return;
  }

  // Populate hero label
  document.getElementById("modal-hero-label").textContent = data.label;
  fillModalCover(projectId);
  modalVisualTab.textContent = visualTabLabel(projectId, data);
  const visualFrame = document.getElementById("modal-visual-frame");
  const flightPanel = document.getElementById("flight-test-panel");
  const propulsionPanel = document.getElementById("propulsion-telemetry-panel");
  const flowchartPanel = document.getElementById("flowchart-panel");
  visualFrame.classList.toggle("timeline-mode", Boolean(data.flightTimeline));
  visualFrame.classList.toggle("propulsion-mode", Boolean(data.propulsionDashboard));
  visualFrame.classList.toggle("flowchart-mode", Boolean(data.flowchart));
  visualFrame.classList.toggle("uav-airframe-mode", projectId === "airframe-opt");
  visualFrame.classList.toggle("fwish-model-mode", projectId === "fwish-gev");
  visualFrame.classList.toggle("wip-rings-mode", projectId === "wing-opt" && !data.flowchart);

  // Populate mission pins
  const pinTop = document.getElementById("modal-pin-top");
  const pinBottom = document.getElementById("modal-pin-bottom");
  if (data.pins && data.pins.top && data.pins.bottom) {
    pinTop.style.display = "";
    pinBottom.style.display = "";
    document.getElementById("modal-pin-top-label").textContent = data.pins.top.label;
    document.getElementById("modal-pin-top-value").textContent = data.pins.top.value;
    document.getElementById("modal-pin-bottom-label").textContent = data.pins.bottom.label;
    document.getElementById("modal-pin-bottom-value").textContent = data.pins.bottom.value;
  } else {
    pinTop.style.display = "none";
    pinBottom.style.display = "none";
  }

  // Populate content
  document.getElementById("modal-title").textContent = data.title;
  document.getElementById("modal-description").textContent = data.description;

  // Populate telemetry header
  const telemetryHeader = document.getElementById("modal-telemetry-header");
  if (telemetryHeader) {
    if (data.telemetryHeader) {
      telemetryHeader.textContent = data.telemetryHeader;
      telemetryHeader.style.display = "";
    } else {
      telemetryHeader.style.display = "none";
    }
  }

  // Populate telemetry strip
  const telemetry = document.getElementById("modal-telemetry");
  telemetry.classList.toggle("single-item", data.telemetry.length === 1);
  telemetry.classList.toggle("three-items", data.telemetry.length === 3);
  telemetry.innerHTML = data.telemetry
    .map(
      (item) =>
        `<div><span>${item.label}</span><strong>${item.value}</strong></div>`
    )
    .join("");

  // Populate media gallery
  const gallery = document.getElementById("modal-media-gallery");
  gallery.classList.toggle("is-scrollable", data.media.length > 4);
  gallery.innerHTML = data.media
    .map((item, index) => {
      if (item.type === "image") {
        return `<div class="modal-media-slot has-media" data-index="${index}"><img src="${item.src}" alt="${item.alt || ""}" loading="lazy" decoding="async"></div>`;
      } else if (item.type === "video") {
        return `<div class="modal-media-slot has-media" data-index="${index}"><video data-src="${item.src}" preload="metadata"></video></div>`;
      } else if (item.type === "pdf") {
        const showLogos = item.showLogos !== false;
        const logosHtml = showLogos
          ? `<div class="pdf-card-logos">
              <span>SIT</span>
              <span>UoG</span>
            </div>`
          : '';
        const subtitle = item.subtitle !== undefined
          ? item.subtitle
          : (item.showSubtitle !== false ? "LES-Based Investigation of Unsteady Wake Effects on the Rear Wing in Tandem WIG Configuration" : "");
        const subtitleHtml = subtitle ? `<p>${subtitle}</p>` : '';
        return `<div class="modal-media-slot has-media pdf-slot" data-index="${index}">
          <div class="pdf-card-preview" aria-hidden="true">
            <div class="pdf-card-topline"></div>
            ${logosHtml}
            <h4>${item.label || "LES-Based Investigation Report"}</h4>
            ${subtitleHtml}
            <span class="pdf-card-author">Carl Louis</span>
          </div>
        </div>`;
      } else if (item.type === "album") {
        const cover = (entry) => entry.poster || entry.src;
        const img1 = item.images[0] ? `<img src="${cover(item.images[0])}" alt="${item.label}" class="album-cover" loading="lazy" decoding="async">` : '';
        const img2 = item.images[1] ? `<img src="${cover(item.images[1])}" alt="" class="album-sheet sheet-2" aria-hidden="true" loading="lazy" decoding="async">` : '<div class="album-sheet sheet-2"></div>';
        const img3 = item.images[2] ? `<img src="${cover(item.images[2])}" alt="" class="album-sheet sheet-3" aria-hidden="true" loading="lazy" decoding="async">` : '<div class="album-sheet sheet-3"></div>';
        return `<div class="modal-media-slot has-media album-slot" data-index="${index}">
          <div class="album-stack" aria-hidden="true">
            ${img3}
            ${img2}
            ${img1}
          </div>
          <div class="album-meta">
            <span class="album-badge">ALBUM &bull; ${item.images.length} ENTRIES</span>
            <h4 class="album-title">${item.label}</h4>
          </div>
        </div>`;
      } else {
        return `<div class="modal-media-slot" data-index="${index}"><div class="media-slot-placeholder">${item.label}</div></div>`;
      }
    })
    .join("");

  // Bind click handler to each slot for opening the detailed media lightbox
  gallery.querySelectorAll(".modal-media-slot").forEach((slot) => {
    const index = parseInt(slot.getAttribute("data-index"), 10);
    slot.addEventListener("click", () => {
      openMediaViewer(projectId, index);
    });

    // Slots are divs, so give the openable ones button semantics for keyboard users.
    if (slot.classList.contains("has-media")) {
      const item = data.media[index];
      slot.setAttribute("tabindex", "0");
      slot.setAttribute("role", "button");
      slot.setAttribute("aria-haspopup", "dialog");
      slot.setAttribute("aria-label", `Open ${item?.label || item?.alt || item?.title || item?.type || "media"}`);
      slot.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          openMediaViewer(projectId, index);
        }
      });
    }
  });

  // Populate tags
  const tagsContainer = document.getElementById("modal-tags");
  tagsContainer.innerHTML = data.tags.map((tag) => `<span>${tag}</span>`).join("");

  if (flightPanel) {
    if (data.flightTimeline) {
      flightPanel.setAttribute("aria-hidden", "false");
      flightPanel.innerHTML = `
        <div class="flight-tech-badges">
          ${data.flightTimeline.badges
          .map((badge) => `<div><span>${badge.label}</span><strong>${badge.value}</strong></div>`)
          .join("")}
        </div>
        <ol class="flight-timeline">
          ${data.flightTimeline.steps
          .map(
            (step, index) => `
              <li class="${step.critical ? "is-critical" : ""} ${step.conclusion ? "is-conclusion" : ""}" style="--step-index: ${index}">
                <div class="timeline-node" aria-hidden="true"></div>
                <div class="timeline-step-card">
                  <span class="timeline-status">${step.badge}</span>
                  <h3>${step.title}</h3>
                  <p>${step.description}</p>
                </div>
              </li>`
          )
          .join("")}
        </ol>
      `;
    } else {
      flightPanel.setAttribute("aria-hidden", "true");
      flightPanel.innerHTML = "";
    }
  }

  if (propulsionPanel) {
    if (data.propulsionDashboard) {
      const dashboard = data.propulsionDashboard;
      propulsionPanel.setAttribute("aria-hidden", "false");
      propulsionPanel.innerHTML = `
        <div class="propulsion-metrics">
          ${dashboard.metrics
          .map((metric) => `<div><span>${metric.label}</span><strong>${metric.value}</strong></div>`)
          .join("")}
        </div>
        <section class="propulsion-chart-card">
          <div class="propulsion-chart-header">
            <span>MEASURED SWEEP DATA</span>
          </div>
          ${buildPropulsionChart(dashboard.data)}
          <div class="propulsion-readouts">
            <h3>8520 Coreless DC Motor with 75mm Propeller</h3>
            ${dashboard.readouts
          .map((readout) => `<div><span>${readout.label}</span><strong>${readout.value}</strong></div>`)
          .join("")}
          </div>
        </section>
      `;
    } else {
      propulsionPanel.setAttribute("aria-hidden", "true");
      propulsionPanel.innerHTML = "";
    }
  }

  if (flowchartPanel) {
    if (data.flowchart) {
      flowchartPanel.setAttribute("aria-hidden", "false");
      if (projectId === "wing-opt") {
        flowchartPanel.innerHTML = `
          <p class="modal-section-heading">PROJECT WORKFLOW</p>
          <div class="aerospace-flowchart-container">
            <svg width="100%" viewBox="0 0 540 855" xmlns="http://www.w3.org/2000/svg" style="background: transparent; font-family: 'JetBrains Mono', monospace;">
              <defs>
                <!-- Glow filter -->
                <filter id="glow-pink" x="-20%" y="-20%" width="140%" height="140%">
                  <feGaussianBlur stdDeviation="4" result="blur" />
                  <feMerge>
                    <feMergeNode in="blur"/>
                    <feMergeNode in="SourceGraphic"/>
                  </feMerge>
                </filter>
                <!-- Arrow heads -->
                <marker id="arrow" viewBox="0 0 10 10" refX="6" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="rgba(148, 163, 184, 0.4)" />
                </marker>
                <marker id="arrow-pink" viewBox="0 0 10 10" refX="6" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="#F3B6D0" />
                </marker>
              </defs>

              <!-- Standard top down connectors -->
              <line x1="270" y1="100" x2="270" y2="135" stroke="rgba(148, 163, 184, 0.3)" stroke-width="1.5" marker-end="url(#arrow)" />
              <line x1="270" y1="200" x2="270" y2="235" stroke="rgba(148, 163, 184, 0.3)" stroke-width="1.5" marker-end="url(#arrow)" />

              <!-- Connectors inside recursive loop -->
              <line x1="270" y1="300" x2="270" y2="335" stroke="#F3B6D0" stroke-width="1.5" marker-end="url(#arrow-pink)" />
              <line x1="270" y1="400" x2="270" y2="435" stroke="#F3B6D0" stroke-width="1.5" marker-end="url(#arrow-pink)" />
              <line x1="270" y1="500" x2="270" y2="535" stroke="#F3B6D0" stroke-width="1.5" marker-end="url(#arrow-pink)" />
              <line x1="270" y1="625" x2="270" y2="650" stroke="#F3B6D0" stroke-width="1.5" marker-end="url(#arrow-pink)" />

              <!-- Left side Loop Back connection path (scaled outward to X=30) -->
              <path d="M 170 690 L 30 690 L 30 267 L 70 267" fill="none" stroke="#F3B6D0" stroke-width="1.5" stroke-dasharray="4,3" marker-end="url(#arrow-pink)" filter="url(#glow-pink)" />
              <text x="40" y="680" fill="#F3B6D0" font-size="9px" font-weight="700">NO [GEN &lt; 10]</text>
              <text x="4" y="258" fill="#F3B6D0" font-size="8px" letter-spacing="0.05em">LOOP: GEN ++</text>

              <!-- YES path to output -->
              <line x1="270" y1="730" x2="270" y2="760" stroke="rgba(148, 163, 184, 0.4)" stroke-width="1.5" marker-end="url(#arrow)" />
              <text x="280" y="748" fill="rgba(148, 163, 184, 0.6)" font-size="9px" font-weight="700">YES [GEN == 10]</text>

              <!-- Node 1: Initial Population Geometry Generation -->
              <g transform="translate(70, 20)">
                <rect width="400" height="80" rx="4" fill="rgba(15, 23, 42, 0.85)" stroke="rgba(148, 163, 184, 0.2)" stroke-width="1" />
                <path d="M 0 5 L 5 0 M 400 5 L 395 0 M 0 75 L 5 80 M 400 75 L 395 80" stroke="rgba(148, 163, 184, 0.4)" />
                <text x="200" y="25" fill="rgba(148, 163, 184, 0.4)" font-size="9px" font-weight="700" text-anchor="middle" letter-spacing="0.05em">SEEDING &amp; CAD SYNTHESIS</text>
                <text x="200" y="42" fill="#ffffff" font-size="11px" font-weight="700" text-anchor="middle" font-family="'Space Grotesk', sans-serif">INITIAL POPULATION GEOMETRY GENERATION</text>
                <text x="200" y="58" fill="rgba(148, 163, 184, 0.7)" font-size="9px" text-anchor="middle">Generate 10 random wing genomes &amp; synthesize 3D wing CAD models</text>
              </g>

              <!-- Node 2: Standard Mesh setup -->
              <g transform="translate(70, 135)">
                <rect width="400" height="65" rx="4" fill="rgba(15, 23, 42, 0.85)" stroke="rgba(148, 163, 184, 0.2)" stroke-width="1" />
                <path d="M 0 5 L 5 0 M 400 5 L 395 0 M 0 60 L 5 65 M 400 60 L 395 65" stroke="rgba(148, 163, 184, 0.4)" />
                <text x="200" y="25" fill="rgba(148, 163, 184, 0.4)" font-size="9px" font-weight="700" text-anchor="middle" letter-spacing="0.05em">DISCRETIZATION</text>
                <text x="200" y="40" fill="#ffffff" font-size="11px" font-weight="700" text-anchor="middle" font-family="'Space Grotesk', sans-serif">STANDARD MESH SETUP</text>
                <text x="200" y="53" fill="rgba(148, 163, 184, 0.7)" font-size="9px" text-anchor="middle">Generate CFD mesh automatically</text>
              </g>

              <!-- Node 3: CFD Evaluation -->
              <g transform="translate(70, 235)">
                <rect width="400" height="65" rx="4" fill="rgba(15, 23, 42, 0.85)" stroke="#F3B6D0" stroke-width="1" />
                <path d="M 0 5 L 5 0 M 400 5 L 395 0 M 0 60 L 5 65 M 400 60 L 395 65" stroke="#F3B6D0" />
                <text x="200" y="25" fill="#F3B6D0" font-size="9px" font-weight="700" text-anchor="middle" letter-spacing="0.05em">SIMULATION</text>
                <text x="200" y="40" fill="#ffffff" font-size="11px" font-weight="700" text-anchor="middle" font-family="'Space Grotesk', sans-serif">CFD EVALUATION (OPENFOAM)</text>
                <text x="200" y="53" fill="rgba(148, 163, 184, 0.7)" font-size="8.5px" text-anchor="middle">Run parallelized ground-effect RANS CFD simulation</text>
              </g>

              <!-- Node 4: Fitness Scoring & Selection -->
              <g transform="translate(70, 335)">
                <rect width="400" height="65" rx="4" fill="rgba(15, 23, 42, 0.85)" stroke="#F3B6D0" stroke-width="1" />
                <path d="M 0 5 L 5 0 M 400 5 L 395 0 M 0 60 L 5 65 M 400 60 L 395 65" stroke="#F3B6D0" />
                <text x="200" y="25" fill="#F3B6D0" font-size="9px" font-weight="700" text-anchor="middle" letter-spacing="0.05em">MERIT VALUE &amp; SURVIVAL</text>
                <text x="200" y="40" fill="#ffffff" font-size="11px" font-weight="700" text-anchor="middle" font-family="'Space Grotesk', sans-serif">FITNESS SCORING &amp; SELECTION</text>
                <text x="200" y="53" fill="rgba(148, 163, 184, 0.9)" font-size="8.5px" text-anchor="middle">Select: Top 20% elite + 20% runner-ups</text>
              </g>

              <!-- Node 5: Crossover -->
              <g transform="translate(70, 435)">
                <rect width="400" height="65" rx="4" fill="rgba(15, 23, 42, 0.85)" stroke="#F3B6D0" stroke-width="1" />
                <path d="M 0 5 L 5 0 M 400 5 L 395 0 M 0 60 L 5 65 M 400 60 L 395 65" stroke="#F3B6D0" />
                <text x="200" y="25" fill="#F3B6D0" font-size="9px" font-weight="700" text-anchor="middle" letter-spacing="0.05em">REPRODUCTION</text>
                <text x="200" y="40" fill="#ffffff" font-size="11px" font-weight="700" text-anchor="middle" font-family="'Space Grotesk', sans-serif">CROSSOVER (BREEDING)</text>
                <text x="200" y="53" fill="rgba(148, 163, 184, 0.9)" font-size="9px" text-anchor="middle">Combine genome parameters from parent wings</text>
              </g>

              <!-- Node 6: Mutation -->
              <g transform="translate(70, 535)">
                <rect width="400" height="90" rx="4" fill="rgba(15, 23, 42, 0.85)" stroke="#F3B6D0" stroke-width="1" />
                <path d="M 0 5 L 5 0 M 400 5 L 395 0 M 0 85 L 5 90 M 400 85 L 395 90" stroke="#F3B6D0" />
                <text x="200" y="25" fill="#F3B6D0" font-size="9px" font-weight="700" text-anchor="middle" letter-spacing="0.05em">GENETIC SHUFFLE</text>
                <text x="200" y="40" fill="#ffffff" font-size="11px" font-weight="700" text-anchor="middle" font-family="'Space Grotesk', sans-serif">MUTATION (DIVERSIFICATION)</text>
                <text x="200" y="58" fill="rgba(148, 163, 184, 0.9)" font-size="8.5px" text-anchor="middle">Apply modifications to airfoil profiles, section twists, chord lengths,</text>
                <text x="200" y="74" fill="rgba(148, 163, 184, 0.9)" font-size="8.5px" text-anchor="middle">spanwise wing curvature, and winglet geometries</text>
              </g>

              <!-- Node 7: Decision (Stop?) -->
              <g transform="translate(270, 690)">
                <polygon points="0,-40 100,0 0,40 -100,0" fill="rgba(15, 23, 42, 0.9)" stroke="#F3B6D0" stroke-width="1.5" />
                <text x="0" y="5" fill="#ffffff" font-size="10px" font-weight="700" text-anchor="middle" letter-spacing="0.05em">STOP?</text>
                <text x="0" y="20" fill="rgba(148, 163, 184, 0.6)" font-size="7.5px" text-anchor="middle">GEN == 10</text>
              </g>

              <!-- Node 8: Optimised Wing Design -->
              <g transform="translate(70, 760)">
                <rect width="400" height="65" rx="4" fill="rgba(244, 182, 194, 0.05)" stroke="rgba(244, 182, 194, 0.3)" stroke-width="1" />
                <path d="M 0 5 L 5 0 M 400 5 L 395 0 M 0 60 L 5 65 M 400 60 L 395 65" stroke="rgba(244, 182, 194, 0.4)" />
                <text x="200" y="25" fill="rgba(244, 182, 194, 0.6)" font-size="9px" font-weight="700" text-anchor="middle" letter-spacing="0.05em">EXTRAPOLATION</text>
                <text x="200" y="42" fill="#ffffff" font-size="12px" font-weight="700" text-anchor="middle" font-family="'Space Grotesk', sans-serif" letter-spacing="0.02em">OPTIMISED WING DESIGN</text>
                <text x="200" y="54" fill="rgba(148, 163, 184, 0.8)" font-size="8.5px" text-anchor="middle">Highest-performing evolved wing profile exported</text>
              </g>
            </svg>
          </div>
        `;
      } else {
        flowchartPanel.innerHTML = `
          <p class="modal-section-heading">PROJECT WORKFLOW</p>
          <div class="flowchart-nodes">
            ${data.flowchart.steps
            .map((step, index) => {
              const isActive = step.active ? "is-active" : "";
              const statusLabel = step.active ? "CURRENT STAGE" : step.status || "UPCOMING";
              return `
                  <div class="flowchart-node-card ${isActive}" style="--node-index: ${index}">
                    <div class="node-indicator">
                      <span class="node-dot"></span>
                      ${step.active ? '<span class="node-pulse"></span>' : ""}
                    </div>
                    <div class="node-content">
                      <div class="node-badge-row">
                        <span class="node-status">${statusLabel}</span>
                        ${step.tag ? `<span class="node-tag">${step.tag}</span>` : ""}
                      </div>
                      <h4>${step.title}</h4>
                      <p>${step.description}</p>
                      ${step.subtext ? `<div class="node-subtext">${step.subtext}</div>` : ""}
                    </div>
                  </div>
                `;
            })
            .join("")}
          </div>
        `;
      }
    } else {
      flowchartPanel.setAttribute("aria-hidden", "true");
      flowchartPanel.innerHTML = "";
    }
  }

  // Show modal
  document.body.classList.add("modal-open");
  overlay.classList.add("active");
  overlay.scrollTop = 0;
  selectModalTab("overview", false);
  openDialogFocus(overlay, closeBtn);

  // The 3D scene lives on the second tab: build it the first time that tab opens, so
  // opening a project never waits on WebGL setup or shader compiles.
  cleanupModalScene();
  pendingModalScene = projectId;
}

function showModalScene() {
  if (!pendingModalScene) {
    resumeModalScene();
    document.querySelector("#modalScene")?._resizeHandler?.();
    return;
  }
  // Let the tab switch paint before the (blocking) WebGL setup starts.
  const id = pendingModalScene;
  requestAnimationFrame(() => setTimeout(() => {
    if (pendingModalScene !== id || modalPanels.visual.hidden) return;
    pendingModalScene = null;
    initModalScene(id);
  }));
}

function closeModal() {
  const coverVideo = document.querySelector("#modal-cover video");
  coverVideo?.pause();
  overlay.classList.remove("active");
  document.body.classList.remove("modal-open");
  closeDialogFocus(overlay);
  const visualFrame = document.getElementById("modal-visual-frame");
  if (visualFrame) {
    visualFrame.classList.remove("timeline-mode");
    visualFrame.classList.remove("propulsion-mode");
    visualFrame.classList.remove("uav-airframe-mode");
    visualFrame.classList.remove("fwish-model-mode");
    visualFrame.classList.remove("wip-rings-mode");
    visualFrame.classList.remove("flowchart-mode");
  }
  const flightPanel = document.getElementById("flight-test-panel");
  if (flightPanel) {
    flightPanel.setAttribute("aria-hidden", "true");
    flightPanel.innerHTML = "";
  }
  const propulsionPanel = document.getElementById("propulsion-telemetry-panel");
  if (propulsionPanel) {
    propulsionPanel.setAttribute("aria-hidden", "true");
    propulsionPanel.innerHTML = "";
  }
  const flowchartPanel = document.getElementById("flowchart-panel");
  if (flowchartPanel) {
    flowchartPanel.setAttribute("aria-hidden", "true");
    flowchartPanel.innerHTML = "";
  }
  cleanupModalScene();
}

/* ── Cover, tabs and the card <-> popup shared-element transition ── */

const modalVisualTab = document.getElementById("modal-tab-visual");
const modalTabs = [document.getElementById("modal-tab-overview"), modalVisualTab];
const modalPanels = {
  overview: document.getElementById("modal-panel-overview"),
  visual: document.getElementById("modal-panel-visual"),
};
const modalTabIndicator = document.querySelector(".modal-tab-indicator");
const SPRING_EASING = getComputedStyle(document.documentElement).getPropertyValue("--spring").trim() || "cubic-bezier(0.23, 1, 0.32, 1)";
const SPRING_MS = 580;

function visualTabLabel(projectId, data) {
  if (data.flightTimeline) return "Flight log";
  if (data.propulsionDashboard) return "Test data";
  if (data.flowchart) return "Pipeline";
  if (projectId === "fwish-gev" || projectId === "airframe-opt") return "3D model";
  return "Visual";
}

// Decode a project's gallery images off the main thread while the pointer is on its card,
// so the popup paints at once instead of decoding full-size photos on its first frame.
const warmedProjects = new Set();
function warmProject(projectId) {
  if (warmedProjects.has(projectId)) return;
  warmedProjects.add(projectId);
  (projectData[projectId]?.media || [])
    .filter((item) => item.type === "image")
    .forEach((item) => {
      const img = new Image();
      img.decoding = "async";
      img.src = item.src;
      img.decode().catch(() => {});
    });
}

// The frame a video is showing now, as a stand-in until its copy has loaded.
function videoFrame(video) {
  if (!video || video.readyState < 2 || !video.videoWidth) return "";
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 640 / video.videoWidth);
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  try {
    canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.8);
  } catch {
    return "";
  }
}

// The popup opens on the same image the card shows, so the two can morph into each other.
function fillModalCover(projectId) {
  const cover = document.getElementById("modal-cover");
  const source = document.querySelector(`.project-card[data-project="${projectId}"] .card-img, .project-card[data-project="${projectId}"] .card-video`);
  cover.innerHTML = "";
  if (!source) return;
  hydrateVideo(source);
  const media = source.cloneNode(true);
  media.className = source.classList.contains("contain") ? "contain" : "";
  media.removeAttribute("style");
  cover.appendChild(media);
  if (media.tagName === "VIDEO") {
    const frame = videoFrame(source);
    if (frame) media.poster = frame;
    media.muted = true;
    media.loop = true;
    media.setAttribute("playsinline", "");
    if (!prefersReducedMotion) media.play().catch(() => {});
  }
}

function placeTabIndicator(animate) {
  const selected = modalTabs.find((tab) => tab.getAttribute("aria-selected") === "true");
  if (!selected || !modalTabIndicator) return;
  if (!animate) modalTabIndicator.style.transition = "none";
  modalTabIndicator.style.setProperty("--tab-x", `${selected.offsetLeft}px`);
  modalTabIndicator.style.setProperty("--tab-w", `${selected.offsetWidth}px`);
  if (!animate) {
    void modalTabIndicator.offsetWidth;
    modalTabIndicator.style.transition = "";
  }
}

function selectModalTab(name, animate = true) {
  modalTabs.forEach((tab) => {
    const on = tab.dataset.tab === name;
    tab.setAttribute("aria-selected", String(on));
    tab.tabIndex = on ? 0 : -1;
  });
  Object.entries(modalPanels).forEach(([key, panel]) => {
    panel.hidden = key !== name;
    panel.classList.remove("is-entering");
  });
  if (animate && !prefersReducedMotion) {
    void modalPanels[name].offsetWidth;
    modalPanels[name].classList.add("is-entering");
  }
  placeTabIndicator(animate);
  // Run the 3D scene only while its tab is showing.
  if (name === "visual") showModalScene();
  else pauseModalScene();
}

modalTabs.forEach((tab, index) => {
  tab.addEventListener("click", () => selectModalTab(tab.dataset.tab));
  tab.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const next = modalTabs[(index + (event.key === "ArrowRight" ? 1 : -1) + modalTabs.length) % modalTabs.length];
    next.focus();
    selectModalTab(next.dataset.tab);
  });
});

let activeProjectCard = null;

function setSharedNames(card, on) {
  const pairs = [
    [card, "pm-card"],
    [card.querySelector(".project-media"), "pm-media"],
    [card.querySelector(".card-trigger"), "pm-title"],
    [card.querySelector(".card-open"), "pm-close"],
  ];
  pairs.forEach(([element, name]) => {
    if (element) element.style.viewTransitionName = on ? name : "";
  });
}

function canMorph(card) {
  if (!card || !document.startViewTransition || prefersReducedMotion) return false;
  const rect = card.getBoundingClientRect();
  return rect.bottom > 0 && rect.top < window.innerHeight;
}

function openProject(card) {
  activeProjectCard = card;
  if (!canMorph(card)) {
    openModal(card.dataset.project);
    return;
  }
  overlay.classList.add("project-overlay-instant");
  setSharedNames(card, true);
  const transition = document.startViewTransition(() => {
    setSharedNames(card, false);
    openModal(card.dataset.project);
    modal.classList.add("vt-named");
  });
  // A click during the morph skips it; that is expected, so don't report it as an error.
  transition.ready.catch(() => {});
  transition.finished.catch(() => {}).finally(() => {
    modal.classList.remove("vt-named");
    overlay.classList.remove("project-overlay-instant");
  });
}

function closeProject() {
  const card = activeProjectCard;
  activeProjectCard = null;
  if (!canMorph(card)) {
    closeModal();
    return;
  }
  overlay.classList.add("project-overlay-instant");
  modal.classList.add("vt-named");
  const transition = document.startViewTransition(() => {
    modal.classList.remove("vt-named");
    closeModal();
    setSharedNames(card, true);
  });
  // A click during the morph skips it; that is expected, so don't report it as an error.
  transition.ready.catch(() => {});
  transition.finished.catch(() => {}).finally(() => {
    setSharedNames(card, false);
    overlay.classList.remove("project-overlay-instant");
  });
}

// Layout animation: the media shortens by exactly what the tags need, so the card keeps its size.
const cardCanHover = window.matchMedia("(hover: hover) and (pointer: fine)");

function setCardExpanded(card, expand) {
  if (!cardCanHover.matches || card.classList.contains("is-expanded") === expand) return;
  const media = card.querySelector(".project-media");
  const tags = card.querySelector(".card-tags");
  if (!media || !tags) return;

  const fromMedia = media.getBoundingClientRect().height;
  const fromTags = tags.getBoundingClientRect().height;
  const fromMargin = parseFloat(getComputedStyle(tags).marginTop) || 0;
  // Only cards with stacked media above their text trade height for tags.
  if (!card.classList.contains("is-featured")) {
    card.classList.toggle("is-expanded", expand);
    return;
  }
  card._layoutAnimations?.forEach((animation) => animation.cancel());

  card.classList.toggle("is-expanded", expand);
  media.style.height = "";
  tags.style.height = "";
  tags.style.marginTop = "";
  const natural = media.getBoundingClientRect().height;
  const toTags = tags.getBoundingClientRect().height;
  const toMargin = parseFloat(getComputedStyle(tags).marginTop) || 0;
  // Collapsed tags occupy -10px (height 0, margin cancelling the body gap).
  const toMedia = expand ? natural - (toTags + toMargin + 10) : natural;

  if (expand) media.style.height = `${toMedia}px`;
  if (prefersReducedMotion) return;

  const timing = { duration: SPRING_MS, easing: SPRING_EASING };
  card._layoutAnimations = [
    media.animate([{ height: `${fromMedia}px` }, { height: `${toMedia}px` }], timing),
    tags.animate(
      [
        { height: `${fromTags}px`, marginTop: `${fromMargin}px` },
        { height: `${toTags}px`, marginTop: `${toMargin}px` },
      ],
      timing
    ),
  ];
}

window.addEventListener("resize", () => {
  document.querySelectorAll(".project-card.is-expanded .project-media").forEach((media) => {
    media.style.height = "";
    media.closest(".project-card").classList.remove("is-expanded");
  });
});

document.querySelectorAll(".project-card[data-project]").forEach((card) => {
  const data = projectData[card.dataset.project];
  const tags = card.querySelector(".card-tags");
  if (tags && data) tags.innerHTML = data.tags.slice(0, 4).map((tag) => `<li>${tag}</li>`).join("");

  card.addEventListener("click", () => openProject(card));
  card.addEventListener("pointerenter", () => warmProject(card.dataset.project));
  card.addEventListener("focusin", () => warmProject(card.dataset.project));
  card.addEventListener("mouseenter", () => setCardExpanded(card, true));
  card.addEventListener("mouseleave", () => setCardExpanded(card, false));
  card.addEventListener("focusin", () => setCardExpanded(card, true));
  card.addEventListener("focusout", (event) => {
    if (!card.contains(event.relatedTarget)) setCardExpanded(card, false);
  });
});

// Video hover play preview with 1-second countdown delay
document.querySelectorAll(".project-card").forEach((card) => {
  const video = card.querySelector("video.card-video");
  if (video) {
    video.muted = true;
    video.loop = true;
    let hoverTimeout = null;

    // Short intent delay so sweeping the cursor across the grid doesn't start every video.
    const startPreview = () => {
      if (prefersReducedMotion) return;
      if (hoverTimeout) clearTimeout(hoverTimeout);
      hoverTimeout = setTimeout(() => {
        video.play().catch((err) => {
          console.warn("Video playback was interrupted or blocked by browser autoplay policy:", err);
        });
      }, 180);
    };

    const stopPreview = () => {
      if (hoverTimeout) {
        clearTimeout(hoverTimeout);
        hoverTimeout = null;
      }
      video.pause();
      video.currentTime = 0;
    };

    card.addEventListener("mouseenter", startPreview);
    card.addEventListener("mouseleave", stopPreview);
    card.addEventListener("focusin", startPreview);
    card.addEventListener("focusout", stopPreview);
  }
});

// Close handlers
closeBtn.addEventListener("click", closeProject);
overlay.addEventListener("click", (e) => {
  if (e.target === overlay) closeProject();
});

/* â”€â”€ Media Lightbox Viewer Functions â”€â”€ */
function openFieldAlbum(categoryId) {
  const category = fieldNoteCategories.find((item) => item.id === categoryId);
  if (!category) return;

  const albumOverlay = document.getElementById("field-album-overlay");
  const title = document.getElementById("field-album-title");
  const kicker = document.getElementById("field-album-kicker");
  const description = document.getElementById("field-album-description");
  const groups = document.getElementById("field-album-groups");
  const items = sortNewestFirst(fieldNotes.filter((item) => item.category === categoryId));
  const albums = new Map();

  items.forEach((item) => {
    if (!albums.has(item.album)) albums.set(item.album, []);
    albums.get(item.album).push(item);
  });

  kicker.textContent = `FIELD NOTES / ${category.label}`;
  title.textContent = category.label;
  description.textContent = "";
  groups.innerHTML = items.length
    ? [...albums.entries()]
      .map(([album, albumItems]) => {
        return `
          <section class="field-album-group">
            <div class="field-album-group-header">
              <div>
                <span>${albumItems.length} ${albumItems.length === 1 ? "ENTRY" : "ENTRIES"}</span>
                <h3>${album}</h3>
              </div>
            </div>
            <div class="field-media-grid">
              ${albumItems.map((item) => `
                <article class="field-media-card" data-field-media-id="${item.id}" tabindex="0" role="button" aria-label="Open ${item.title}">
                  <div class="field-media-thumb">
                    ${mediaElementMarkup(item)}
                    ${item.type === "video" ? '<span class="field-video-badge">VIDEO</span>' : ""}
                  </div>
                  <div class="field-media-copy">
                    <h4>${item.title}</h4>
                  </div>
                </article>`).join("")}
            </div>
          </section>`;
      })
      .join("")
    : `<section class="field-album-empty">${buildRingPlaceholder("AWAITING MEDIA")}<p>Add media to the ${category.label.toLowerCase()} folder and register it in src/data/fieldNotes.js.</p></section>`;

  groups.querySelectorAll(".field-media-card").forEach((card) => {
    const open = () => {
      const selectedItem = items.find((item) => item.id === card.dataset.fieldMediaId);
      if (selectedItem) openRawMediaViewer(selectedItem);
    };
    card.addEventListener("click", open);
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open();
      }
    });
  });

  document.body.classList.add("modal-open");
  albumOverlay.classList.add("active");
  albumOverlay.setAttribute("aria-hidden", "false");
  openDialogFocus(albumOverlay, document.getElementById("field-album-close"));
}

function closeFieldAlbum() {
  const albumOverlay = document.getElementById("field-album-overlay");
  albumOverlay.classList.remove("active");
  albumOverlay.setAttribute("aria-hidden", "true");
  document.body.classList.remove("modal-open");
  closeDialogFocus(albumOverlay);
}

const fieldAlbumClose = document.getElementById("field-album-close");
const fieldAlbumOverlay = document.getElementById("field-album-overlay");
fieldAlbumClose?.addEventListener("click", closeFieldAlbum);
fieldAlbumOverlay?.addEventListener("click", (event) => {
  if (event.target === fieldAlbumOverlay) closeFieldAlbum();
});

function openRawMediaViewer(item) {
  mediaViewerItems = [item];
  mediaViewerIndex = 0;
  renderMediaViewerItem(item);
  mediaViewerOverlay.classList.add("raw-active");
}

function openMediaItems(items, index = 0) {
  mediaViewerItems = items;
  mediaViewerIndex = index;
  const item = mediaViewerItems[mediaViewerIndex];
  if (!item) return;

  renderMediaViewerItem(item);
}

// Phones and tablets (and any browser without a built-in PDF viewer) get PDF.js pages.
function usePdfCanvas() {
  return navigator.pdfViewerEnabled === false || window.matchMedia("(max-width: 980px), (pointer: coarse)").matches;
}

// The viewer opens (or moves on) at once and shows this until the file itself is ready.
// `events` are the element events that mean it can be seen.
function markPending(element, events) {
  mediaViewerDisplay.classList.add("is-pending");
  mediaViewerDisplay.setAttribute("aria-busy", "true");
  const settle = () => {
    if (!element.isConnected) return; // already moved on to another item
    mediaViewerDisplay.classList.remove("is-pending");
    mediaViewerDisplay.removeAttribute("aria-busy");
  };
  events.forEach((name) => element.addEventListener(name, settle, { once: true }));
  element.addEventListener("error", () => {
    if (!element.isConnected) return;
    settle();
    const note = document.createElement("p");
    note.className = "media-viewer-error";
    note.setAttribute("role", "status");
    note.textContent = "This file couldn't be loaded. Check your connection and open it again.";
    element.replaceWith(note);
  }, { once: true });
  return settle;
}

// Fetch the photos on either side so next/previous has them ready.
function preloadAdjacentImages() {
  const count = mediaViewerItems.length;
  if (count < 2) return;
  [1, -1].forEach((step) => {
    const next = mediaViewerItems[(mediaViewerIndex + step + count) % count];
    const src = next?.type === "image" ? next.src : next?.poster;
    if (src) new Image().src = src;
  });
}

function renderMediaViewerItem(item) {
  // Clear previous content
  mediaViewerDisplay.innerHTML = "";
  mediaViewerDisplay.classList.remove("is-pending");
  mediaViewerDisplay.removeAttribute("aria-busy");
  mediaViewerOverlay.classList.toggle("pdf-active", item.type === "pdf");
  mediaViewerOverlay.classList.toggle("has-sequence", mediaViewerItems.length > 1);
  mediaViewerOverlay.classList.toggle("image-mode", item.type === "image");
  mediaViewerOverlay.classList.toggle("no-sidebar", Boolean(item.noSidebar));

  // Title selection
  let displayTitle = item.title || item.alt || item.label || "Asset view";
  mediaViewerTitle.textContent = displayTitle;

  // Description selection
  const displayDesc = item.description || item.alt || item.label || "No dynamic log documentation available.";
  mediaViewerDescription.textContent = displayDesc;

  // Populate Display
  if (item.type === "image") {
    const img = document.createElement("img");
    img.src = item.src;
    img.alt = displayTitle;
    mediaViewerDisplay.appendChild(img);
    if (img.complete && img.naturalWidth) {
      preloadAdjacentImages();
    } else {
      markPending(img, ["load"]);
      img.addEventListener("load", () => img.isConnected && preloadAdjacentImages(), { once: true });
    }
  } else if (item.type === "video") {
    const video = document.createElement("video");
    video.src = item.src;
    if (item.poster) video.poster = item.poster;
    video.autoplay = Boolean(item.autoplay);
    video.loop = true;
    video.controls = true;
    video.muted = true;
    video.setAttribute("playsinline", "true");
    if (!item.poster) {
      // Stand in with the frame its thumbnail is already showing.
      const thumb = [...document.querySelectorAll(".modal-media-slot video, .field-media-thumb video")]
        .find((candidate) => candidate.getAttribute("src") === item.src);
      const frame = videoFrame(thumb);
      if (frame) video.poster = frame;
    }
    mediaViewerDisplay.appendChild(video);
    markPending(video, ["loadedmetadata", "loadeddata"]); // iOS sends only the first until play
    preloadAdjacentImages();
  } else if (item.type === "pdf" && usePdfCanvas()) {
    // Phones can't show a PDF in an iframe, so draw its pages directly.
    const pages = document.createElement("div");
    pages.className = "media-viewer-pdf media-viewer-pdf-pages";
    pages.tabIndex = 0;
    pages.setAttribute("role", "region");
    pages.setAttribute("aria-label", displayTitle);
    const open = document.createElement("a");
    open.className = "media-viewer-pdf-open";
    open.href = item.src;
    open.target = "_blank";
    open.rel = "noopener noreferrer";
    open.textContent = "Open PDF ↗";
    pages.appendChild(open);
    mediaViewerDisplay.appendChild(pages);
    const settle = markPending(pages, []);
    import("./src/pdfPages.js")
      .then(({ renderPdfPages }) => renderPdfPages(pages, item.src))
      .then(settle)
      .catch(() => {
        settle();
        const note = document.createElement("p");
        note.className = "media-viewer-pdf-error";
        note.textContent = "The report couldn't be shown here. Use Open PDF instead.";
        pages.appendChild(note);
      });
  } else if (item.type === "pdf") {
    const iframe = document.createElement("iframe");
    iframe.src = `${item.src}#view=FitH&page=1`;
    iframe.title = displayTitle;
    iframe.className = "media-viewer-pdf";
    mediaViewerDisplay.appendChild(iframe);
    markPending(iframe, ["load"]);
  } else {
    // Conceptual placeholder presentation
    const placeholder = document.createElement("div");
    placeholder.className = "media-viewer-placeholder";
    placeholder.innerHTML = `
      <div class="placeholder-grid-bg"></div>
      <div class="placeholder-hud-circle"></div>
      <span class="placeholder-label">${item.label || "CONCEPT INTERFACE"}</span>
      <span class="placeholder-sub">CONCEPTUAL SCHEMATIC / ARCHIVE DATA ONLY</span>
    `;
    mediaViewerDisplay.appendChild(placeholder);
  }

  // Add Date metadata overlay on top right of the display
  if (item.date) {
    const metaContainer = document.createElement("div");
    metaContainer.className = "media-viewer-meta";

    const dateEl = document.createElement("span");
    dateEl.className = "media-viewer-meta-date";
    dateEl.textContent = item.date;
    metaContainer.appendChild(dateEl);

    mediaViewerDisplay.appendChild(metaContainer);
  }

  // Activate lightbox overlay
  mediaViewerOverlay.classList.add("active");
  mediaViewerOverlay.setAttribute("aria-hidden", "false");
  openDialogFocus(mediaViewerOverlay, mediaViewerClose);
}

function openMediaViewer(projectId, index) {
  const project = projectData[projectId];
  if (!project) return;
  const item = project.media[index];
  if (item && item.type === "album") {
    openMediaItems(item.images, 0);
  } else {
    openMediaItems(project.media, index);
  }
}

function showAdjacentMedia(direction) {
  if (mediaViewerItems.length <= 1) return;
  mediaViewerIndex = (mediaViewerIndex + direction + mediaViewerItems.length) % mediaViewerItems.length;
  renderMediaViewerItem(mediaViewerItems[mediaViewerIndex]);
}

function closeMediaViewer() {
  const video = mediaViewerDisplay.querySelector("video");
  if (video) {
    video.pause();
  }
  mediaViewerOverlay.classList.remove("active");
  mediaViewerOverlay.classList.remove("pdf-active");
  mediaViewerOverlay.classList.remove("raw-active");
  mediaViewerOverlay.classList.remove("has-sequence");
  mediaViewerOverlay.classList.remove("peeking");
  mediaViewerOverlay.classList.remove("image-mode");
  mediaViewerOverlay.classList.remove("no-sidebar");
  mediaViewerOverlay.setAttribute("aria-hidden", "true");
  mediaViewerDisplay.innerHTML = "";
  mediaViewerItems = [];
  mediaViewerIndex = 0;
  closeDialogFocus(mediaViewerOverlay);
}

// Media Viewer Action Listeners
mediaViewerClose.addEventListener("click", closeMediaViewer);
mediaViewerOverlay.addEventListener("click", (e) => {
  if (e.target === mediaViewerOverlay) closeMediaViewer();
});
mediaViewerPrev?.addEventListener("click", (e) => {
  e.stopPropagation();
  showAdjacentMedia(-1);
});
mediaViewerNext?.addEventListener("click", (e) => {
  e.stopPropagation();
  showAdjacentMedia(1);
});

// Mobile touch swipe gestures for lightbox navigation
let touchStartX = 0;
let touchStartY = 0;
mediaViewerOverlay.addEventListener("touchstart", (e) => {
  touchStartX = e.changedTouches[0].screenX;
  touchStartY = e.changedTouches[0].screenY;
}, { passive: true });

mediaViewerOverlay.addEventListener("touchend", (e) => {
  const touchEndX = e.changedTouches[0].screenX;
  const touchEndY = e.changedTouches[0].screenY;

  const diffX = touchEndX - touchStartX;
  const diffY = touchEndY - touchStartY;

  // Verify horizontal gesture and drag threshold
  if (Math.abs(diffX) > Math.abs(diffY) && Math.abs(diffX) > 42) {
    if (diffX < 0) {
      showAdjacentMedia(1); // Swipe left -> Next
    } else {
      showAdjacentMedia(-1); // Swipe right -> Prev
    }
  }
}, { passive: true });

const fieldNotesSection = document.getElementById("field-notes");
let fieldNotesRendered = false;

function renderFieldNotesWhenVisible() {
  if (fieldNotesRendered) return;
  fieldNotesRendered = true;
  renderFieldNotes();
}

if (fieldNotesSection) {
  const fieldNotesObserver = new IntersectionObserver(
    (entries, observer) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        renderFieldNotesWhenVisible();
        observer.disconnect();
      }
    },
    { rootMargin: "180px 0px", threshold: 0.01 }
  );
  fieldNotesObserver.observe(fieldNotesSection);
} else {
  renderFieldNotesWhenVisible();
}

// Escape key listener for both modal and media viewer overlays
document.addEventListener("keydown", (e) => {
  if (e.key === "Tab") {
    trapDialogFocus(e);
  } else if (e.key === "Escape") {
    if (mediaViewerOverlay.classList.contains("active")) {
      closeMediaViewer();
    } else if (fieldAlbumOverlay?.classList.contains("active")) {
      closeFieldAlbum();
    } else if (overlay.classList.contains("active")) {
      closeProject();
    }
  } else if (mediaViewerOverlay.classList.contains("active") && e.key === "ArrowLeft") {
    showAdjacentMedia(-1);
  } else if (mediaViewerOverlay.classList.contains("active") && e.key === "ArrowRight") {
    showAdjacentMedia(1);
  }
});
