/**
 * STOCX Landing Page Controller
 * - Single coordinated scroll + rAF loop driving:
 *   1. Pinned 3D warehouse hero choreography (Three.js r186)
 *   2. Self-drawing SVG supply chain workflow path
 *   3. Pinned horizontal capability reel (desktop) / clean vertical stack (mobile)
 * - Live summary metrics + SQLite cookie-backed Login / Create Account modal
 */

import * as THREE from "three";
import * as BufferGeometryUtils from "three/addons/utils/BufferGeometryUtils.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { ApiError } from "/js/api.js";
import { getCurrentUser, login, register } from "/js/auth.js";

const DESKTOP_BREAKPOINT = 960;
const NAV_HEIGHT = 64;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const SHELF_Y = [0.22, 1.54, 2.86];
const BAY_WIDTH = 2.3;
const RACK_DEPTH = 1.15;
const RACK_HEIGHT = 4.04;
const ROW_SPACING = 3.7;
const PALLET_HEIGHT = 0.13;

// Deterministic layout matching seeded STOCX bays (A-01 through C-04)
const DEMO_CRATES = [
  { bay: "A-01", row: 0, col: 0, level: 1, sku: "SKU-10412", qty: 42, target: 60, status: "in_stock" },
  { bay: "A-02", row: 0, col: 1, level: 1, sku: "SKU-10518", qty: 18, target: 30, status: "in_stock" },
  { bay: "A-03", row: 0, col: 2, level: 2, sku: "SKU-10604", qty: 95, target: 120, status: "in_stock" },
  { bay: "A-04", row: 0, col: 3, level: 3, sku: "SKU-10722", qty: 140, target: 180, status: "in_stock" },
  { bay: "B-01", row: 1, col: 0, level: 1, sku: "SKU-10815", qty: 26, target: 40, status: "in_stock" },
  { bay: "B-02", row: 1, col: 1, level: 2, sku: "SKU-10889", qty: 9, target: 45, status: "low_stock" },
  { bay: "B-03", row: 1, col: 2, level: 3, sku: "SKU-10910", qty: 210, target: 250, status: "in_stock" },
  { bay: "B-04", row: 1, col: 3, level: 2, sku: "SKU-10924", qty: 12, target: 50, status: "low_stock", isHeroTarget: true },
  { bay: "C-01", row: 2, col: 0, level: 1, sku: "SKU-11005", qty: 0, target: 35, status: "out_of_stock" },
  { bay: "C-02", row: 2, col: 1, level: 2, sku: "SKU-11048", qty: 6, target: 25, status: "low_stock" },
  { bay: "C-03", row: 2, col: 2, level: 3, sku: "SKU-11102", qty: 64, target: 80, status: "in_stock" },
  { bay: "C-04", row: 2, col: 3, level: 1, sku: "SKU-11190", qty: 0, target: 24, status: "out_of_stock" },
];

const STATUS_COLORS = {
  in_stock: { fill: 0x34d399, edge: 0x059669, emissive: 0x047857 },
  low_stock: { fill: 0xfbbf24, edge: 0xd97706, emissive: 0xb45309 },
  out_of_stock: { fill: 0xcbd5e1, edge: 0x94a3b8, emissive: 0x475569 },
};

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function makeBakedBox(w, h, d, x, y, z, rotX = 0, rotY = 0, rotZ = 0) {
  const g = new THREE.BoxGeometry(w, h, d);
  if (rotX !== 0) g.rotateX(rotX);
  if (rotY !== 0) g.rotateY(rotY);
  if (rotZ !== 0) g.rotateZ(rotZ);
  g.translate(x, y, z);
  return g;
}

// ============================================================================
// Three.js r186 Hero Warehouse Choreography
// ============================================================================

class HeroWarehouse3D {
  constructor({ viewportEl, hostEl, fallbackEl, calloutEl, calloutDotEl, calloutTitleEl, calloutSubEl }) {
    this.viewportEl = viewportEl;
    this.hostEl = hostEl;
    this.fallbackEl = fallbackEl;
    this.calloutEl = calloutEl;
    this.calloutDotEl = calloutDotEl;
    this.calloutTitleEl = calloutTitleEl;
    this.calloutSubEl = calloutSubEl;

    this.supported = true;
    this.disposed = false;
    this.loopRunning = false;
    this.inView = true;
    this.reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    this.scrollProgress = 0;
    this.isDesktop = window.innerWidth > DESKTOP_BREAKPOINT;
    this.zoomFactor = 1.0;
    this.targetZoomFactor = 1.0;
    this.pointerParallax = { x: 0, y: 0, targetX: 0, targetY: 0 };
    this.inspectedCrate = null;
    this.hoveredCrate = null;

    this.pickables = [];
    this.targetCrate = null;
    this.targetWorldPos = new THREE.Vector3();

    // Pre-allocated scratch vectors/colors (zero per-frame allocations)
    this._camBasePos = new THREE.Vector3();
    this._camBaseTarget = new THREE.Vector3();
    this._camGoalPos = new THREE.Vector3();
    this._camCurrentPos = new THREE.Vector3(9.6, 7.6, 10.8);
    this._camCurrentTarget = new THREE.Vector3(0.1, 1.45, 0);
    this._camOffset = new THREE.Vector3();
    this._projVec = new THREE.Vector3();
    this._pointerNdc = new THREE.Vector2();

    this._posWide = new THREE.Vector3(9.6, 7.6, 10.8);
    this._targetWide = new THREE.Vector3(0.1, 1.45, 0);
    this._posFocus = new THREE.Vector3();
    this._posRestock = new THREE.Vector3();

    this._amberFill = new THREE.Color(STATUS_COLORS.low_stock.fill);
    this._emeraldFill = new THREE.Color(STATUS_COLORS.in_stock.fill);
    this._amberEdge = new THREE.Color(STATUS_COLORS.low_stock.edge);
    this._emeraldEdge = new THREE.Color(STATUS_COLORS.in_stock.edge);
    this._amberEmissive = new THREE.Color(STATUS_COLORS.low_stock.emissive);
    this._emeraldEmissive = new THREE.Color(STATUS_COLORS.in_stock.emissive);

    this._boundAnimate = () => this._animate();
    this._boundPointerMove = (e) => this._onPointerMove(e);
    this._boundPointerLeave = () => this._onPointerLeave();
    this._boundPointerClick = (e) => this._onPointerClick(e);

    this._init();
  }

  _init() {
    try {
      this.renderer = new THREE.WebGLRenderer({
        antialias: true,
        powerPreference: "high-performance",
      });
    } catch (_err) {
      this._activateFallback();
      return;
    }

    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    this.renderer.shadowMap.enabled = true;
    // PCFShadowMap is Three.js r186 soft filtered PCF shadow mapping
    this.renderer.shadowMap.type = THREE.PCFShadowMap;

    this.hostEl.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xf8fafc);
    this.scene.fog = new THREE.Fog(0xf8fafc, 22, 44);

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const roomEnv = new RoomEnvironment();
    this._envRT = pmrem.fromScene(roomEnv, 0.04);
    this.scene.environment = this._envRT.texture;
    this.scene.environmentIntensity = 0.3;
    roomEnv.dispose();
    pmrem.dispose();

    const width = Math.max(this.hostEl.clientWidth, 300);
    const height = Math.max(this.hostEl.clientHeight, 260);
    this.camera = new THREE.PerspectiveCamera(38, width / height, 0.1, 100);
    this.camera.position.copy(this._camCurrentPos);
    this.camera.lookAt(this._camCurrentTarget);

    this._setupLightsAndFloor();
    this._buildRacksAndCrates();

    this.raycaster = new THREE.Raycaster();
    this.raycaster.layers.set(1);

    this.timer = new THREE.Timer();
    this.timer.connect(document);

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(this.hostEl);

    this.intersectionObserver = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        this.inView = Boolean(entry && entry.isIntersecting);
        if (this.inView) {
          this._startLoop();
        } else {
          this._stopLoop();
        }
      },
      { threshold: 0.02 }
    );
    this.intersectionObserver.observe(this.viewportEl);

    this.renderer.domElement.addEventListener("pointermove", this._boundPointerMove, { passive: true });
    this.renderer.domElement.addEventListener("pointerleave", this._boundPointerLeave, { passive: true });
    this.renderer.domElement.addEventListener("click", this._boundPointerClick);

    this.handleResize();
    this._startLoop();
  }

  _activateFallback() {
    this.supported = false;
    if (this.fallbackEl) this.fallbackEl.hidden = false;
    if (this.calloutEl) {
      this.calloutEl.classList.add("is-visible");
      this.calloutEl.style.transform = "translate3d(18px, 18px, 0)";
    }
  }

  _setupLightsAndFloor() {
    const hemi = new THREE.HemisphereLight(0xffffff, 0xe2e8f0, 1.05);
    this.scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.7);
    keyLight.position.set(10, 15, 11);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(1024, 1024);
    keyLight.shadow.camera.left = -11;
    keyLight.shadow.camera.right = 11;
    keyLight.shadow.camera.top = 11;
    keyLight.shadow.camera.bottom = -11;
    keyLight.shadow.camera.near = 1;
    keyLight.shadow.camera.far = 38;
    keyLight.shadow.bias = -0.0005;
    keyLight.shadow.normalBias = 0.02;
    this.scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xf1f5f9, 0.55);
    fillLight.position.set(-9, 8, -8);
    this.scene.add(fillLight);

    const floorGeo = new THREE.PlaneGeometry(46, 46);
    const floorMat = new THREE.ShadowMaterial({ opacity: 0.12 });
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = 0.001;
    floor.receiveShadow = true;
    floor.matrixAutoUpdate = false;
    floor.updateMatrix();
    this.scene.add(floor);

    const grid = new THREE.GridHelper(32, 32, 0xcbd5e1, 0xe2e8f0);
    grid.position.y = 0;
    grid.matrixAutoUpdate = false;
    grid.updateMatrix();
    this.scene.add(grid);
  }

  _slotPosition(row, col, level) {
    const totalW = 4 * BAY_WIDTH;
    const totalD = 2 * ROW_SPACING;
    const x = -totalW / 2 + (col + 0.5) * BAY_WIDTH;
    const z = -totalD / 2 + row * ROW_SPACING;
    const shelfY = SHELF_Y[clamp(level - 1, 0, 2)];
    return { x, shelfY, z };
  }

  _buildRacksAndCrates() {
    const steelParts = [];
    const beamParts = [];
    const palletParts = [];

    const totalW = 4 * BAY_WIDTH;
    const totalD = 2 * ROW_SPACING;
    const uprightW = 0.075;
    const beamH = 0.08;

    for (let r = 0; r < 3; r += 1) {
      const zCenter = -totalD / 2 + r * ROW_SPACING;
      const zFront = zCenter + RACK_DEPTH / 2;
      const zBack = zCenter - RACK_DEPTH / 2;

      for (let c = 0; c <= 4; c += 1) {
        const xPost = -totalW / 2 + c * BAY_WIDTH;
        steelParts.push(makeBakedBox(uprightW, RACK_HEIGHT, uprightW, xPost, RACK_HEIGHT / 2, zFront));
        steelParts.push(makeBakedBox(uprightW, RACK_HEIGHT, uprightW, xPost, RACK_HEIGHT / 2, zBack));

        for (let b = 0; b < 3; b += 1) {
          const yLow = 0.45 + b * 1.18;
          const yMid = yLow + 0.56;
          const diagLen = Math.hypot(RACK_DEPTH, 1.12);
          const angle = Math.atan2(1.12, RACK_DEPTH) * (b % 2 === 0 ? 1 : -1);
          steelParts.push(makeBakedBox(0.035, 0.035, diagLen, xPost, yMid, zCenter, angle, 0, 0));
        }
      }

      for (let s = 0; s < SHELF_Y.length; s += 1) {
        const sy = SHELF_Y[s];
        beamParts.push(makeBakedBox(totalW + uprightW, beamH, 0.06, 0, sy - beamH / 2, zFront));
        beamParts.push(makeBakedBox(totalW + uprightW, beamH, 0.06, 0, sy - beamH / 2, zBack));
      }

      for (let c = 0; c < 4; c += 1) {
        const xBay = -totalW / 2 + (c + 0.5) * BAY_WIDTH;
        for (let s = 0; s < SHELF_Y.length; s += 1) {
          const sy = SHELF_Y[s];
          palletParts.push(makeBakedBox(BAY_WIDTH - 0.36, 0.055, RACK_DEPTH - 0.16, xBay, sy + PALLET_HEIGHT - 0.028, zCenter));
          palletParts.push(makeBakedBox(0.12, 0.075, RACK_DEPTH - 0.2, xBay - 0.72, sy + 0.038, zCenter));
          palletParts.push(makeBakedBox(0.12, 0.075, RACK_DEPTH - 0.2, xBay + 0.72, sy + 0.038, zCenter));
        }
      }
    }

    const steelMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.46, metalness: 0.62 });
    const beamMat = new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.52, metalness: 0.45 });
    const palletMat = new THREE.MeshStandardMaterial({ color: 0xd6bfa2, roughness: 0.85, metalness: 0.04 });

    const steelMesh = new THREE.Mesh(BufferGeometryUtils.mergeGeometries(steelParts), steelMat);
    const beamMesh = new THREE.Mesh(BufferGeometryUtils.mergeGeometries(beamParts), beamMat);
    const palletMesh = new THREE.Mesh(BufferGeometryUtils.mergeGeometries(palletParts), palletMat);

    for (const part of [...steelParts, ...beamParts, ...palletParts]) {
      part.dispose();
    }

    for (const m of [steelMesh, beamMesh, palletMesh]) {
      m.castShadow = true;
      m.receiveShadow = true;
      m.matrixAutoUpdate = false;
      m.updateMatrix();
      this.scene.add(m);
    }

    // Shared crate geometries and non-target materials
    this.crateGeo = new THREE.BoxGeometry(1.52, 0.9, 0.9);
    this.crateEdgeGeo = new THREE.EdgesGeometry(this.crateGeo);

    const sharedInMat = new THREE.MeshStandardMaterial({
      color: STATUS_COLORS.in_stock.fill,
      roughness: 0.42,
      metalness: 0.06,
    });
    const sharedLowMat = new THREE.MeshStandardMaterial({
      color: STATUS_COLORS.low_stock.fill,
      roughness: 0.42,
      metalness: 0.06,
    });
    const sharedEmptyMat = new THREE.MeshStandardMaterial({
      color: STATUS_COLORS.out_of_stock.fill,
      roughness: 0.6,
      metalness: 0.02,
      transparent: true,
      opacity: 0.24,
      depthWrite: false,
    });
    const edgeInMat = new THREE.LineBasicMaterial({ color: STATUS_COLORS.in_stock.edge });
    const edgeLowMat = new THREE.LineBasicMaterial({ color: STATUS_COLORS.low_stock.edge });
    const edgeEmptyMat = new THREE.LineBasicMaterial({ color: STATUS_COLORS.out_of_stock.edge });

    for (const item of DEMO_CRATES) {
      const { x, shelfY, z } = this._slotPosition(item.row, item.col, item.level);
      const y = shelfY + PALLET_HEIGHT + 0.45;

      let mat;
      let edgeMat;
      if (item.isHeroTarget) {
        mat = new THREE.MeshStandardMaterial({
          color: STATUS_COLORS.low_stock.fill,
          emissive: STATUS_COLORS.low_stock.emissive,
          emissiveIntensity: 0.08,
          roughness: 0.36,
          metalness: 0.08,
        });
        edgeMat = new THREE.LineBasicMaterial({ color: STATUS_COLORS.low_stock.edge });
      } else if (item.status === "in_stock") {
        mat = sharedInMat;
        edgeMat = edgeInMat;
      } else if (item.status === "low_stock") {
        mat = sharedLowMat;
        edgeMat = edgeLowMat;
      } else {
        mat = sharedEmptyMat;
        edgeMat = edgeEmptyMat;
      }

      const mesh = new THREE.Mesh(this.crateGeo, mat);
      mesh.position.set(x, y, z);
      mesh.castShadow = item.status !== "out_of_stock";
      mesh.receiveShadow = true;
      mesh.layers.enable(1);
      mesh.userData = { ...item };

      const edges = new THREE.LineSegments(this.crateEdgeGeo, edgeMat);
      mesh.add(edges);
      this.scene.add(mesh);
      this.pickables.push(mesh);

      if (item.isHeroTarget) {
        this.targetCrate = mesh;
        this.targetEdgeMat = edgeMat;
        this.targetWorldPos.set(x, y, z);
        this._posFocus.set(x + 2.75, y + 1.15, z + 3.85);
        this._posRestock.set(x + 3.8, y + 2.05, z + 5.2);
      }
    }
  }

  setScrollProgress(progress, isDesktop) {
    this.scrollProgress = clamp(progress, 0, 1);
    this.isDesktop = isDesktop;
  }

  zoomBy(factor) {
    this.targetZoomFactor = clamp(this.targetZoomFactor * factor, 0.68, 1.45);
  }

  resetCamera() {
    this.targetZoomFactor = 1.0;
    this.inspectedCrate = null;
  }

  handleResize() {
    if (!this.supported || this.disposed) return;
    const width = Math.max(this.hostEl.clientWidth, 1);
    const height = Math.max(this.hostEl.clientHeight, 1);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }

  _onPointerMove(event) {
    if (!this.supported || this.disposed) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    const ny = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    this.pointerParallax.targetX = clamp(nx, -1, 1);
    this.pointerParallax.targetY = clamp(ny, -1, 1);

    this._pointerNdc.set(nx, ny);
    this.raycaster.setFromCamera(this._pointerNdc, this.camera);
    const hit = this.raycaster.intersectObjects(this.pickables, false)[0];
    this.hoveredCrate = hit ? hit.object : null;
    this.renderer.domElement.style.cursor = this.hoveredCrate ? "pointer" : "default";
  }

  _onPointerLeave() {
    this.pointerParallax.targetX = 0;
    this.pointerParallax.targetY = 0;
    this.hoveredCrate = null;
    if (this.renderer?.domElement) {
      this.renderer.domElement.style.cursor = "default";
    }
  }

  _onPointerClick(event) {
    if (!this.supported || this.disposed) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    this._pointerNdc.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1
    );
    this.raycaster.setFromCamera(this._pointerNdc, this.camera);
    const hit = this.raycaster.intersectObjects(this.pickables, false)[0];
    this.inspectedCrate = hit ? hit.object : null;
  }

  _startLoop() {
    if (!this.supported || this.disposed || this.loopRunning) return;
    this.loopRunning = true;
    this.timer.update();
    this.renderer.setAnimationLoop(this._boundAnimate);
  }

  _stopLoop() {
    if (!this.supported || !this.loopRunning) return;
    this.loopRunning = false;
    this.renderer.setAnimationLoop(null);
  }

  _updateCallout(anchorWorldPos, titleText, subText, dotClass, visible) {
    if (!this.calloutEl) return;
    this.calloutEl.classList.toggle("is-visible", visible);
    if (!visible) return;

    this.calloutTitleEl.textContent = titleText;
    this.calloutSubEl.textContent = subText;
    this.calloutDotEl.className = `callout-dot ${dotClass}`;

    this._projVec.copy(anchorWorldPos);
    this._projVec.y += 0.55;
    this._projVec.project(this.camera);

    const w = this.hostEl.clientWidth;
    const h = this.hostEl.clientHeight;
    const rawX = ((this._projVec.x + 1) * 0.5) * w;
    const rawY = ((-this._projVec.y + 1) * 0.5) * h;

    const cardW = this.calloutEl.offsetWidth || 190;
    const cardH = this.calloutEl.offsetHeight || 56;
    const clampedX = clamp(rawX - cardW * 0.5, 14, Math.max(14, w - cardW - 56));
    const clampedY = clamp(rawY - cardH - 12, 14, Math.max(14, h - cardH - 14));

    this.calloutEl.style.transform = `translate3d(${clampedX.toFixed(1)}px, ${clampedY.toFixed(1)}px, 0)`;
  }

  _animate() {
    if (!this.supported || this.disposed) return;

    this.timer.update();
    const dt = Math.min(this.timer.getDelta(), 0.05);
    const p = this.isDesktop ? this.scrollProgress : 0.0;

    // 1. Scroll-driven camera choreography
    const focusT = smoothstep(0.28, 0.62, p);
    const restockCamT = smoothstep(0.68, 0.96, p);
    const restockBlend = this.isDesktop ? smoothstep(0.72, 0.9, p) : 0.0;

    this._camBasePos.lerpVectors(this._posWide, this._posFocus, focusT);
    if (restockCamT > 0) {
      this._camBasePos.lerp(this._posRestock, restockCamT);
    }

    this._camBaseTarget.lerpVectors(this._targetWide, this.targetWorldPos, focusT);

    // Subtle mouse parallax strongest in 0% to 35% overview phase
    const parallaxStrength = this.reducedMotion ? 0 : (1 - focusT * 0.72);
    const dampLambda = this.reducedMotion ? 60 : 6.5;
    this.pointerParallax.x = THREE.MathUtils.damp(this.pointerParallax.x, this.pointerParallax.targetX, dampLambda, dt);
    this.pointerParallax.y = THREE.MathUtils.damp(this.pointerParallax.y, this.pointerParallax.targetY, dampLambda, dt);
    this.zoomFactor = THREE.MathUtils.damp(this.zoomFactor, this.targetZoomFactor, 8, dt);

    // Apply zoom factor along camera-to-target vector
    this._camOffset.subVectors(this._camBasePos, this._camBaseTarget).multiplyScalar(this.zoomFactor);
    this._camGoalPos.copy(this._camBaseTarget).add(this._camOffset);
    this._camGoalPos.x += this.pointerParallax.x * 0.55 * parallaxStrength;
    this._camGoalPos.y += this.pointerParallax.y * 0.3 * parallaxStrength;

    const camLambda = this.reducedMotion ? 80 : 7.5;
    this._camCurrentPos.x = THREE.MathUtils.damp(this._camCurrentPos.x, this._camGoalPos.x, camLambda, dt);
    this._camCurrentPos.y = THREE.MathUtils.damp(this._camCurrentPos.y, this._camGoalPos.y, camLambda, dt);
    this._camCurrentPos.z = THREE.MathUtils.damp(this._camCurrentPos.z, this._camGoalPos.z, camLambda, dt);

    this._camCurrentTarget.x = THREE.MathUtils.damp(this._camCurrentTarget.x, this._camBaseTarget.x, camLambda, dt);
    this._camCurrentTarget.y = THREE.MathUtils.damp(this._camCurrentTarget.y, this._camBaseTarget.y, camLambda, dt);
    this._camCurrentTarget.z = THREE.MathUtils.damp(this._camCurrentTarget.z, this._camBaseTarget.z, camLambda, dt);

    this.camera.position.copy(this._camCurrentPos);
    this.camera.lookAt(this._camCurrentTarget);

    // 2. Target Bay B-04 restock material & scale transition
    if (this.targetCrate) {
      this.targetCrate.material.color.lerpColors(this._amberFill, this._emeraldFill, restockBlend);
      this.targetCrate.material.emissive.lerpColors(this._amberEmissive, this._emeraldEmissive, restockBlend);
      this.targetEdgeMat.color.lerpColors(this._amberEdge, this._emeraldEdge, restockBlend);

      const focusGlow = smoothstep(0.32, 0.55, p) * 0.16;
      this.targetCrate.material.emissiveIntensity = 0.05 + focusGlow;

      const settlePulse = this.reducedMotion ? 0 : Math.sin(restockBlend * Math.PI) * 0.085;
      const hoverBoost = this.hoveredCrate === this.targetCrate ? 0.03 : 0;
      const s = 1.0 + settlePulse + hoverBoost;
      this.targetCrate.scale.set(s, s, s);
    }

    // 3. Floating callout (clicked crate takes priority, otherwise scroll choreography B-04)
    if (this.inspectedCrate) {
      const info = this.inspectedCrate.userData;
      const isRestockedTarget = info.isHeroTarget && restockBlend > 0.55;
      const statusLabel = isRestockedTarget
        ? "Restocked"
        : info.status === "in_stock"
          ? "In Stock"
          : info.status === "low_stock"
            ? "Low Stock"
            : "Out of Stock";
      const dotClass = isRestockedTarget
        ? "is-in"
        : info.status === "in_stock"
          ? "is-in"
          : info.status === "low_stock"
            ? "is-low"
            : "is-out";
      const displayQty = isRestockedTarget ? info.target : info.qty;
      this._updateCallout(
        this.inspectedCrate.position,
        `Bay ${info.bay} \u2022 ${statusLabel}`,
        `${info.sku} \u2022 ${displayQty} / ${info.target} units`,
        dotClass,
        true
      );
    } else if (this.isDesktop && p >= 0.34) {
      const restocked = restockBlend >= 0.55;
      const units = Math.round(12 + (50 - 12) * restockBlend);
      this._updateCallout(
        this.targetWorldPos,
        restocked ? "Bay B-04 \u2022 Restocked" : "Bay B-04 \u2022 Low Stock",
        `SKU-10924 \u2022 ${units} / 50 units`,
        restocked ? "is-in" : "is-low",
        true
      );
    } else {
      this._updateCallout(this.targetWorldPos, "", "", "is-low", false);
    }

    this.renderer.render(this.scene, this.camera);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this._stopLoop();

    if (this.resizeObserver) this.resizeObserver.disconnect();
    if (this.intersectionObserver) this.intersectionObserver.disconnect();
    if (this.timer) this.timer.dispose();

    if (this.renderer?.domElement) {
      this.renderer.domElement.removeEventListener("pointermove", this._boundPointerMove);
      this.renderer.domElement.removeEventListener("pointerleave", this._boundPointerLeave);
      this.renderer.domElement.removeEventListener("click", this._boundPointerClick);
    }

    const disposedGeos = new Set();
    const disposedMats = new Set();
    if (this.scene) {
      this.scene.traverse((obj) => {
        if (obj.geometry && !disposedGeos.has(obj.geometry)) {
          disposedGeos.add(obj.geometry);
          obj.geometry.dispose();
        }
        if (obj.material) {
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const mat of mats) {
            if (!disposedMats.has(mat)) {
              disposedMats.add(mat);
              mat.dispose();
            }
          }
        }
        if (typeof obj.dispose === "function") {
          obj.dispose();
        }
      });
    }

    if (this._envRT) this._envRT.dispose();
    if (this.renderer) {
      this.renderer.dispose();
    }
  }
}

// ============================================================================
// DOM References & Page State
// ============================================================================

const el = {
  nav: document.getElementById("landing-nav"),
  navLinks: Array.from(document.querySelectorAll(".nav-link")),
  navBtnLogin: document.getElementById("nav-btn-login"),
  navBtnWorkspace: document.getElementById("nav-btn-workspace"),

  heroTrack: document.getElementById("overview"),
  heroStage: document.getElementById("hero-stage"),
  heroBtnSignin: document.getElementById("hero-btn-signin"),
  metricSkus: document.getElementById("metric-skus"),
  metricSuppliers: document.getElementById("metric-suppliers"),
  metricAlerts: document.getElementById("metric-alerts"),
  heroStageLabel: document.getElementById("hero-stage-label"),
  heroStageBar: document.getElementById("hero-stage-bar"),

  heroViewportCard: document.getElementById("hero-viewport-card"),
  hero3dHost: document.getElementById("hero-3d-host"),
  hero3dFallback: document.getElementById("hero-3d-fallback"),
  heroBtnZoomIn: document.getElementById("hero-btn-zoom-in"),
  heroBtnZoomOut: document.getElementById("hero-btn-zoom-out"),
  heroBtnReset: document.getElementById("hero-btn-reset"),
  heroCallout: document.getElementById("hero-callout"),
  heroCalloutDot: document.getElementById("hero-callout-dot"),
  heroCalloutTitle: document.getElementById("hero-callout-title"),
  heroCalloutSub: document.getElementById("hero-callout-sub"),

  workflowSection: document.getElementById("workflow"),
  workflowTimeline: document.getElementById("workflow-timeline"),
  workflowPathActive: document.getElementById("workflow-path-active"),
  workflowSteps: Array.from(document.querySelectorAll(".workflow-step")),

  reelTrack: document.getElementById("capabilities"),
  reelSticky: document.getElementById("reel-sticky"),
  reelViewport: document.getElementById("reel-viewport"),
  reelStrip: document.getElementById("reel-strip"),
  reelCounter: document.getElementById("reel-counter"),
  reelProgressFill: document.getElementById("reel-progress-fill"),

  architectureSection: document.getElementById("architecture"),
  ctaBtnLogin: document.getElementById("cta-btn-login"),

  // Auth modal
  modalAuth: document.getElementById("modal-auth"),
  modalAuthTitle: document.getElementById("modal-auth-title"),
  modalAuthClose: document.getElementById("modal-auth-close"),
  authTabLogin: document.getElementById("auth-tab-login"),
  authTabRegister: document.getElementById("auth-tab-register"),
  authFormError: document.getElementById("auth-form-error"),
  formLogin: document.getElementById("form-login"),
  loginEmail: document.getElementById("auth-login-email"),
  loginPassword: document.getElementById("auth-login-password"),
  btnLoginSubmit: document.getElementById("btn-login-submit"),
  btnUseDemo: document.getElementById("btn-use-demo"),
  formRegister: document.getElementById("form-register"),
  regName: document.getElementById("auth-reg-name"),
  regEmail: document.getElementById("auth-reg-email"),
  regPassword: document.getElementById("auth-reg-password"),
  regRole: document.getElementById("auth-reg-role"),
  btnRegisterSubmit: document.getElementById("btn-register-submit"),
};

const state = {
  user: null,
  authMode: "login",
  lastTriggerEl: null,
  reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
};

const heroScene = new HeroWarehouse3D({
  viewportEl: el.heroViewportCard,
  hostEl: el.hero3dHost,
  fallbackEl: el.hero3dFallback,
  calloutEl: el.heroCallout,
  calloutDotEl: el.heroCalloutDot,
  calloutTitleEl: el.heroCalloutTitle,
  calloutSubEl: el.heroCalloutSub,
});

// ============================================================================
// Single Coordinated Scroll Choreography Loop
// ============================================================================

let workflowPathLen = 0;
let scrollRafId = 0;

function initWorkflowPath() {
  if (!el.workflowPathActive) return;
  workflowPathLen = el.workflowPathActive.getTotalLength();
  el.workflowPathActive.style.strokeDasharray = `${workflowPathLen}`;
  el.workflowPathActive.style.strokeDashoffset = state.reducedMotion ? "0" : `${workflowPathLen}`;
}

function updateActiveNavLink() {
  const sections = [
    { id: "overview", node: el.heroTrack },
    { id: "workflow", node: el.workflowSection },
    { id: "capabilities", node: el.reelTrack },
    { id: "architecture", node: el.architectureSection },
  ];
  const probeY = window.innerHeight * 0.35;
  let activeId = "overview";
  for (const sec of sections) {
    if (!sec.node) continue;
    const rect = sec.node.getBoundingClientRect();
    if (rect.top <= probeY) {
      activeId = sec.id;
    }
  }
  for (const link of el.navLinks) {
    link.classList.toggle("is-active", link.dataset.section === activeId);
  }
}

function updateScrollChoreography() {
  scrollRafId = 0;
  const scrollY = window.scrollY;
  const vh = window.innerHeight;
  const isDesktop = window.innerWidth > DESKTOP_BREAKPOINT;

  // 1. Sticky top nav surface separation
  el.nav.classList.toggle("is-scrolled", scrollY > 12);
  updateActiveNavLink();

  // 2. Section 1: Pinned 3D Warehouse Hero Stage (0% -> 100%)
  if (el.heroTrack) {
    const heroRect = el.heroTrack.getBoundingClientRect();
    const heroScrollable = Math.max(1, el.heroTrack.offsetHeight - vh);
    const heroProgress = isDesktop ? clamp(-heroRect.top / heroScrollable, 0, 1) : 0;

    heroScene.setScrollProgress(heroProgress, isDesktop);

    if (el.heroStageBar && el.heroStageLabel) {
      el.heroStageBar.style.transform = `scaleX(${(0.08 + heroProgress * 0.92).toFixed(3)})`;
      if (heroProgress < 0.35) {
        el.heroStageLabel.textContent = "Architectural overview";
      } else if (heroProgress < 0.7) {
        el.heroStageLabel.textContent = "Bay B-04 inspection";
      } else {
        el.heroStageLabel.textContent = "Live restock sync";
      }
    }
  }

  // 3. Section 2: Self-Drawing Supply Chain Path
  if (el.workflowTimeline && el.workflowPathActive && workflowPathLen > 0) {
    const wfRect = el.workflowTimeline.getBoundingClientRect();
    const wfProgress = state.reducedMotion
      ? 1
      : clamp((vh * 0.72 - wfRect.top) / Math.max(1, wfRect.height * 0.78), 0, 1);

    el.workflowPathActive.style.strokeDashoffset = `${(workflowPathLen * (1 - wfProgress)).toFixed(2)}`;

    for (const step of el.workflowSteps) {
      const threshold = Number(step.dataset.threshold || 0);
      step.classList.toggle("is-reached", wfProgress >= threshold);
    }
  }

  // 4. Section 3: Pinned Horizontal Capability Reel (desktop) / vertical stack (mobile)
  if (el.reelTrack && el.reelStrip && el.reelViewport) {
    if (isDesktop) {
      const reelRect = el.reelTrack.getBoundingClientRect();
      const stickyH = Math.max(1, vh - NAV_HEIGHT);
      const scrollable = Math.max(1, el.reelTrack.offsetHeight - stickyH);
      const reelProgress = clamp((NAV_HEIGHT - reelRect.top) / scrollable, 0, 1);
      const maxTranslate = Math.max(0, el.reelStrip.scrollWidth - el.reelViewport.clientWidth);

      el.reelStrip.style.transform = `translate3d(${(-reelProgress * maxTranslate).toFixed(2)}px, 0, 0)`;

      const cardIdx = Math.min(4, Math.floor(reelProgress * 3.999) + 1);
      if (el.reelCounter) el.reelCounter.textContent = `${cardIdx} / 4`;
      if (el.reelProgressFill) {
        el.reelProgressFill.style.transform = `scaleX(${(0.25 + reelProgress * 0.75).toFixed(3)})`;
      }
    } else {
      el.reelStrip.style.transform = "";
    }
  }
}

function scheduleScrollUpdate() {
  if (scrollRafId === 0) {
    scrollRafId = window.requestAnimationFrame(updateScrollChoreography);
  }
}

// ============================================================================
// Live Summary Metrics & Auth UI State
// ============================================================================

async function loadLiveSummary() {
  try {
    const response = await fetch("/api/dashboard/summary", { credentials: "same-origin" });
    if (!response.ok) return;
    const summary = await response.json();
    const totalProducts = Number(summary.total_products) || 0;
    const activeSuppliers = Number(summary.active_suppliers) || 0;
    const lowStockCount = Number(summary.low_stock_count) || 0;

    if (el.metricSkus) el.metricSkus.textContent = String(totalProducts);
    if (el.metricSuppliers) el.metricSuppliers.textContent = String(activeSuppliers);
    if (el.metricAlerts) el.metricAlerts.textContent = String(lowStockCount);
  } catch (_err) {
    // Graceful fallback keeps initial metric values visible
  }
}

function syncAuthButtons() {
  const signedIn = Boolean(state.user);
  if (el.navBtnLogin) {
    el.navBtnLogin.textContent = signedIn ? "Go to Dashboard" : "Log in";
  }
  if (el.heroBtnSignin) {
    el.heroBtnSignin.textContent = signedIn ? "Go to Dashboard" : "Sign in to Workspace";
  }
  if (el.ctaBtnLogin) {
    el.ctaBtnLogin.textContent = signedIn ? "Go to Dashboard" : "Log in";
  }
}

// ============================================================================
// Login / Create Account Modal + Focus Trap
// ============================================================================

function clearModalErrors() {
  el.authFormError.hidden = true;
  el.authFormError.textContent = "";
  for (const node of el.modalAuth.querySelectorAll(".field-error")) {
    node.textContent = "";
  }
  for (const input of el.modalAuth.querySelectorAll(".is-invalid")) {
    input.classList.remove("is-invalid");
  }
}

function applyModalErrors(formEl, message, fieldErrors = {}) {
  clearModalErrors();
  let hasFieldError = false;
  for (const [field, msg] of Object.entries(fieldErrors)) {
    const errNode = formEl.querySelector(`[data-error-for="${field}"]`);
    const input = formEl.querySelector(`[name="${field}"]`);
    if (errNode) {
      errNode.textContent = msg;
      hasFieldError = true;
    }
    if (input) input.classList.add("is-invalid");
  }
  if (message || !hasFieldError) {
    el.authFormError.textContent = message || "Please check the highlighted fields.";
    el.authFormError.hidden = false;
  }
}

function setAuthMode(mode) {
  state.authMode = mode === "register" ? "register" : "login";
  const isLogin = state.authMode === "login";

  el.authTabLogin.classList.toggle("is-active", isLogin);
  el.authTabLogin.setAttribute("aria-selected", String(isLogin));
  el.authTabRegister.classList.toggle("is-active", !isLogin);
  el.authTabRegister.setAttribute("aria-selected", String(!isLogin));

  el.formLogin.hidden = !isLogin;
  el.formRegister.hidden = isLogin;
  el.modalAuthTitle.textContent = isLogin ? "Sign in to STOCX" : "Create STOCX account";

  clearModalErrors();
  const focusEl = isLogin ? el.loginEmail : el.regName;
  if (focusEl && !el.modalAuth.hidden) focusEl.focus();
}

function openAuthModal(mode = "login", triggerEl = null) {
  state.lastTriggerEl = triggerEl || document.activeElement;
  el.modalAuth.hidden = false;
  document.body.classList.add("modal-open");
  setAuthMode(mode);
}

function closeAuthModal() {
  if (el.modalAuth.hidden) return;
  el.modalAuth.hidden = true;
  document.body.classList.remove("modal-open");
  clearModalErrors();
  if (state.lastTriggerEl && typeof state.lastTriggerEl.focus === "function") {
    state.lastTriggerEl.focus();
  }
}

function getModalFocusable() {
  const selector = 'button:not([disabled]):not([hidden]), input:not([disabled]):not([type="hidden"]), a[href]';
  return Array.from(el.modalAuth.querySelectorAll(selector)).filter((node) => {
    return node.offsetParent !== null;
  });
}

function handleModalKeydown(event) {
  if (el.modalAuth.hidden) return;

  if (event.key === "Escape") {
    event.preventDefault();
    closeAuthModal();
    return;
  }

  if (event.key === "Tab") {
    const focusable = getModalFocusable();
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }
}

async function handleLoginSubmit(event) {
  event.preventDefault();
  clearModalErrors();

  const email = el.loginEmail.value.trim();
  const password = el.loginPassword.value;
  const fieldErrors = {};

  if (!email || !EMAIL_RE.test(email)) {
    fieldErrors.email = "Enter a valid email address.";
  }
  if (!password) {
    fieldErrors.password = "Enter your password.";
  }
  if (Object.keys(fieldErrors).length > 0) {
    applyModalErrors(el.formLogin, "Please correct the highlighted fields.", fieldErrors);
    return;
  }

  el.btnLoginSubmit.disabled = true;
  el.btnLoginSubmit.textContent = "Signing in...";

  try {
    await login({ email, password });
    window.location.assign("/app");
  } catch (err) {
    if (err instanceof ApiError) {
      applyModalErrors(el.formLogin, err.message, err.fieldErrors);
    } else {
      applyModalErrors(el.formLogin, "Sign-in failed. Please try again.");
    }
    el.btnLoginSubmit.disabled = false;
    el.btnLoginSubmit.textContent = "Log in";
  }
}

async function handleRegisterSubmit(event) {
  event.preventDefault();
  clearModalErrors();

  const fullName = el.regName.value.trim();
  const email = el.regEmail.value.trim();
  const password = el.regPassword.value;
  const role = el.regRole.value.trim();
  const fieldErrors = {};

  if (!fullName) {
    fieldErrors.full_name = "Enter your full name.";
  }
  if (!email || !EMAIL_RE.test(email)) {
    fieldErrors.email = "Enter a valid work email address.";
  }
  if (password.length < 6) {
    fieldErrors.password = "Password must be at least 6 characters.";
  }
  if (Object.keys(fieldErrors).length > 0) {
    applyModalErrors(el.formRegister, "Please correct the highlighted fields.", fieldErrors);
    return;
  }

  el.btnRegisterSubmit.disabled = true;
  el.btnRegisterSubmit.textContent = "Creating account...";

  try {
    await register({ full_name: fullName, email, password, role });
    window.location.assign("/app");
  } catch (err) {
    if (err instanceof ApiError) {
      applyModalErrors(el.formRegister, err.message, err.fieldErrors);
    } else {
      applyModalErrors(el.formRegister, "Account creation failed. Please try again.");
    }
    el.btnRegisterSubmit.disabled = false;
    el.btnRegisterSubmit.textContent = "Create account";
  }
}

// ============================================================================
// Wiring & Bootstrap
// ============================================================================

function handleWorkspaceAction(triggerEl) {
  if (state.user) {
    window.location.assign("/app");
  } else {
    openAuthModal("login", triggerEl);
  }
}

function wireEvents() {
  window.addEventListener("scroll", scheduleScrollUpdate, { passive: true });
  window.addEventListener("resize", () => {
    heroScene.handleResize();
    scheduleScrollUpdate();
  }, { passive: true });
  window.addEventListener("pagehide", () => {
    heroScene.dispose();
  });

  el.heroBtnZoomIn.addEventListener("click", () => heroScene.zoomBy(0.84));
  el.heroBtnZoomOut.addEventListener("click", () => heroScene.zoomBy(1.18));
  el.heroBtnReset.addEventListener("click", () => heroScene.resetCamera());

  el.navBtnLogin.addEventListener("click", () => handleWorkspaceAction(el.navBtnLogin));
  el.navBtnWorkspace.addEventListener("click", () => handleWorkspaceAction(el.navBtnWorkspace));
  el.heroBtnSignin.addEventListener("click", () => handleWorkspaceAction(el.heroBtnSignin));
  el.ctaBtnLogin.addEventListener("click", () => handleWorkspaceAction(el.ctaBtnLogin));

  el.authTabLogin.addEventListener("click", () => setAuthMode("login"));
  el.authTabRegister.addEventListener("click", () => setAuthMode("register"));
  el.modalAuthClose.addEventListener("click", closeAuthModal);
  el.modalAuth.addEventListener("click", (event) => {
    if (event.target === el.modalAuth) closeAuthModal();
  });
  document.addEventListener("keydown", handleModalKeydown);

  el.btnUseDemo.addEventListener("click", () => {
    setAuthMode("login");
    el.loginEmail.value = "admin@stocx.io";
    el.loginPassword.value = "admin123";
    clearModalErrors();
    el.btnLoginSubmit.focus();
  });

  el.formLogin.addEventListener("submit", handleLoginSubmit);
  el.formRegister.addEventListener("submit", handleRegisterSubmit);
}

async function init() {
  initWorkflowPath();
  wireEvents();
  updateScrollChoreography();

  try {
    const user = await getCurrentUser();
    state.user = user;
    syncAuthButtons();
    if (user) {
      await loadLiveSummary();
    }
  } catch (_err) {
    // Ignore transient auth check errors on landing page
  }

  const params = new URLSearchParams(window.location.search);
  if (params.get("login") === "1" && !state.user) {
    openAuthModal("login");
  }
}

init();
