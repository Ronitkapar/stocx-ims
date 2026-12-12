/**
 * STOCX 3D Warehouse Racking Visualizer (Three.js r186)
 * - Uses THREE.Timer, THREE.PCFShadowMap, NeutralToneMapping, RoomEnvironment IBL
 * - Merges static steel racking & wooden pallets via BufferGeometryUtils
 * - Shares crate BoxGeometry & EdgesGeometry across all products with clean disposal
 * - Layer-filtered Raycaster picking + bidirectional table sync + single-WebGL reparenting
 */

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import * as BufferGeometryUtils from "three/addons/utils/BufferGeometryUtils.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

const SHELF_Y = [0.22, 1.56, 2.9];
const BAY_WIDTH = 2.35;
const RACK_DEPTH = 1.18;
const RACK_HEIGHT = 4.12;
const ROW_SPACING = 3.85;
const PALLET_HEIGHT = 0.13;

const STATUS_STYLE = {
  in_stock: {
    color: 0x34d399,
    edge: 0x059669,
    emissive: 0x047857,
  },
  low_stock: {
    color: 0xfbbf24,
    edge: 0xd97706,
    emissive: 0xb45309,
  },
  out_of_stock: {
    color: 0xcbd5e1,
    edge: 0x94a3b8,
    emissive: 0x475569,
  },
};

const DEFAULT_CAMERA_POS = new THREE.Vector3(10.2, 8.4, 11.8);
const DEFAULT_CAMERA_TARGET = new THREE.Vector3(0, 1.45, 0);

function parseBayCode(bayCode) {
  const cleaned = String(bayCode || "A-01").trim().toUpperCase();
  const match = cleaned.match(/^([A-Z]+)-?(\d+)$/);
  if (match) {
    const letters = match[1];
    const rowIdx = Math.max(0, letters.charCodeAt(0) - 65);
    const colNum = Math.max(1, parseInt(match[2], 10));
    return { rowIdx, colIdx: colNum - 1, label: cleaned };
  }
  let hash = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    hash = (hash * 31 + cleaned.charCodeAt(i)) % 12;
  }
  return { rowIdx: Math.floor(hash / 4), colIdx: hash % 4, label: cleaned };
}

function makeBakedBox(w, h, d, x, y, z, rotX = 0, rotY = 0, rotZ = 0) {
  const g = new THREE.BoxGeometry(w, h, d);
  if (rotX !== 0) g.rotateX(rotX);
  if (rotY !== 0) g.rotateY(rotY);
  if (rotZ !== 0) g.rotateZ(rotZ);
  g.translate(x, y, z);
  return g;
}

export class WarehouseScene3D {
  constructor({
    stageEl,
    canvasHostEl,
    tooltipEl,
    tooltipTitleEl,
    tooltipSubEl,
    onSelect,
    onHover,
  }) {
    this.stageEl = stageEl;
    this.canvasHostEl = canvasHostEl;
    this.tooltipEl = tooltipEl;
    this.tooltipTitleEl = tooltipTitleEl;
    this.tooltipSubEl = tooltipSubEl;
    this.onSelect = onSelect || (() => {});
    this.onHover = onHover || (() => {});

    this.supported = true;
    this.paused = false;
    this._loopRunning = false;
    this._disposed = false;
    this._animateLoop = () => this._animate();
    this.reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    this.rowsCount = 3;
    this.colsCount = 4;

    this.crates = new Map();
    this.pickableMeshes = [];
    this.selectedId = null;
    this.hoveredId = null;

    this.cameraTween = null;
    this.pointerDownPos = { x: 0, y: 0 };
    this.isPointerDown = false;

    // Pre-allocated scratch math objects (zero allocations per frame)
    this._scratchVec = new THREE.Vector3();
    this._scratchVec2 = new THREE.Vector3();
    this._scratchColor = new THREE.Color();
    this._pointerNDC = new THREE.Vector2();

    this.rackMeshes = [];
    this.sharedMaterials = {};

    this._initRendererAndScene();
  }

  _initRendererAndScene() {
    try {
      this.renderer = new THREE.WebGLRenderer({
        antialias: true,
        powerPreference: "high-performance",
      });
    } catch (_err) {
      this.supported = false;
      this.canvasHostEl.innerHTML =
        '<div class="scene-fallback"><strong>3D preview unavailable</strong><span>WebGL context could not be initialized in this browser.</span></div>';
      return;
    }

    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    this.renderer.shadowMap.enabled = true;
    // PCFShadowMap is r186's soft filtered PCF map (replaces deprecated PCFSoftShadowMap)
    this.renderer.shadowMap.type = THREE.PCFShadowMap;

    this.canvasHostEl.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xf8fafc);
    this.scene.fog = new THREE.Fog(0xf8fafc, 22, 46);

    // Subtle studio environment reflections via PMREM RoomEnvironment
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const roomEnv = new RoomEnvironment();
    this._envRT = pmrem.fromScene(roomEnv, 0.04);
    this.scene.environment = this._envRT.texture;
    this.scene.environmentIntensity = 0.32;
    roomEnv.dispose();
    pmrem.dispose();

    const width = Math.max(this.stageEl.clientWidth, 320);
    const height = Math.max(this.stageEl.clientHeight, 320);
    this.camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 120);
    this.camera.position.copy(DEFAULT_CAMERA_POS);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.07;
    this.controls.target.copy(DEFAULT_CAMERA_TARGET);
    this.controls.minDistance = 4.5;
    this.controls.maxDistance = 26;
    this.controls.minPolarAngle = 0.22;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.08;
    this.controls.panSpeed = 0.75;
    this.controls.rotateSpeed = 0.75;
    this.controls.addEventListener("start", () => {
      this.cameraTween = null;
    });

    this._setupLightingAndFloor();
    this._initSharedResources();
    this._buildRackStructure(this.rowsCount, this.colsCount);

    this.raycaster = new THREE.Raycaster();
    this.raycaster.layers.set(1);

    this.timer = new THREE.Timer();
    this.timer.connect(document);

    this._bindEvents();
    this.handleResize();

    this._startLoop();
  }

  _setupLightingAndFloor() {
    const hemi = new THREE.HemisphereLight(0xffffff, 0xe2e8f0, 1.05);
    this.scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.75);
    keyLight.position.set(10, 16, 11);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(2048, 2048);
    keyLight.shadow.camera.left = -13;
    keyLight.shadow.camera.right = 13;
    keyLight.shadow.camera.top = 13;
    keyLight.shadow.camera.bottom = -13;
    keyLight.shadow.camera.near = 1;
    keyLight.shadow.camera.far = 42;
    keyLight.shadow.normalBias = 0.02;
    keyLight.shadow.bias = -0.0002;
    keyLight.shadow.intensity = 0.42;
    this.scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xe0f2fe, 0.45);
    fillLight.position.set(-9, 8, -7);
    this.scene.add(fillLight);

    const floorGeo = new THREE.PlaneGeometry(46, 46);
    const floorMat = new THREE.ShadowMaterial({ opacity: 0.14 });
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = 0.001;
    floor.receiveShadow = true;
    floor.matrixAutoUpdate = false;
    floor.updateMatrix();
    this.scene.add(floor);
    this._floor = floor;

    const grid = new THREE.GridHelper(32, 32, 0xcbd5e1, 0xe2e8f0);
    grid.position.y = 0.002;
    grid.matrixAutoUpdate = false;
    grid.updateMatrix();
    this.scene.add(grid);
    this._grid = grid;
  }

  _initSharedResources() {
    this.unitBoxGeo = new THREE.BoxGeometry(1, 1, 1);
    this.unitEdgesGeo = new THREE.EdgesGeometry(this.unitBoxGeo, 15);

    this.sharedMaterials.upright = new THREE.MeshStandardMaterial({
      color: 0x475569,
      metalness: 0.52,
      roughness: 0.42,
    });
    this.sharedMaterials.beam = new THREE.MeshStandardMaterial({
      color: 0x64748b,
      metalness: 0.42,
      roughness: 0.46,
    });
    this.sharedMaterials.pallet = new THREE.MeshStandardMaterial({
      color: 0xd6b48a,
      metalness: 0.0,
      roughness: 0.85,
    });
    this.sharedMaterials.aislePad = new THREE.MeshStandardMaterial({
      color: 0xe2e8f0,
      metalness: 0.0,
      roughness: 0.92,
    });
  }

  _disposeRackStructure() {
    for (const mesh of this.rackMeshes) {
      this.scene.remove(mesh);
      mesh.geometry.dispose();
      mesh.dispose();
    }
    this.rackMeshes = [];
  }

  _buildRackStructure(rowsCount, colsCount) {
    this._disposeRackStructure();
    this.rowsCount = rowsCount;
    this.colsCount = colsCount;

    const uprightParts = [];
    const beamParts = [];
    const palletParts = [];
    const padParts = [];

    const totalWidth = colsCount * BAY_WIDTH;
    const xStart = -totalWidth / 2;
    const zStart = -((rowsCount - 1) * ROW_SPACING) / 2;

    const postSize = 0.085;
    const halfD = RACK_DEPTH / 2;
    const braceLen = Math.hypot(RACK_DEPTH - postSize, 1.24);
    const braceAngle = Math.atan2(1.24, RACK_DEPTH - postSize);

    for (let r = 0; r < rowsCount; r += 1) {
      const zCenter = zStart + r * ROW_SPACING;

      // Subtle architectural floor strip under each rack row
      padParts.push(
        makeBakedBox(totalWidth + 0.5, 0.012, RACK_DEPTH + 0.36, 0, 0.007, zCenter)
      );

      // Vertical frame uprights + side bracing at each bay boundary
      for (let c = 0; c <= colsCount; c += 1) {
        const x = xStart + c * BAY_WIDTH;
        const zFront = zCenter + halfD;
        const zBack = zCenter - halfD;

        uprightParts.push(makeBakedBox(postSize, RACK_HEIGHT, postSize, x, RACK_HEIGHT / 2, zFront));
        uprightParts.push(makeBakedBox(postSize, RACK_HEIGHT, postSize, x, RACK_HEIGHT / 2, zBack));

        // Base footplates
        uprightParts.push(makeBakedBox(0.18, 0.03, 0.18, x, 0.015, zFront));
        uprightParts.push(makeBakedBox(0.18, 0.03, 0.18, x, 0.015, zBack));

        // Horizontal side ties
        for (const ty of [0.35, 1.65, 2.95, 3.95]) {
          uprightParts.push(makeBakedBox(0.045, 0.045, RACK_DEPTH, x, ty, zCenter));
        }

        // Diagonal industrial bracing between levels
        uprightParts.push(
          makeBakedBox(0.035, 0.035, braceLen, x, 1.0, zCenter, braceAngle, 0, 0)
        );
        uprightParts.push(
          makeBakedBox(0.035, 0.035, braceLen, x, 2.3, zCenter, -braceAngle, 0, 0)
        );
        uprightParts.push(
          makeBakedBox(0.035, 0.035, braceLen, x, 3.45, zCenter, braceAngle * 0.82, 0, 0)
        );
      }

      // Horizontal load beams + wire-deck cross bars + wooden pallets per bay & shelf level
      for (let c = 0; c < colsCount; c += 1) {
        const xCenter = xStart + (c + 0.5) * BAY_WIDTH;
        const beamSpan = BAY_WIDTH - postSize;

        for (let s = 0; s < SHELF_Y.length; s += 1) {
          const yBeam = SHELF_Y[s];
          beamParts.push(
            makeBakedBox(beamSpan, 0.085, 0.06, xCenter, yBeam, zCenter + halfD)
          );
          beamParts.push(
            makeBakedBox(beamSpan, 0.085, 0.06, xCenter, yBeam, zCenter - halfD)
          );

          // Cross deck supports
          for (const dx of [-0.62, 0, 0.62]) {
            beamParts.push(
              makeBakedBox(0.04, 0.035, RACK_DEPTH - 0.08, xCenter + dx, yBeam + 0.02, zCenter)
            );
          }

          // Wooden pallet seated on the shelf beam
          const palletBaseY = yBeam + 0.042;
          const palletW = BAY_WIDTH - 0.42;
          const palletD = RACK_DEPTH - 0.14;
          // 3 stringer runners
          for (const sx of [-palletW * 0.42, 0, palletW * 0.42]) {
            palletParts.push(
              makeBakedBox(0.075, 0.08, palletD, xCenter + sx, palletBaseY + 0.04, zCenter)
            );
          }
          // 4 slatted top deck boards
          for (const dz of [-0.38, -0.13, 0.13, 0.38]) {
            palletParts.push(
              makeBakedBox(palletW, 0.035, 0.16, xCenter, palletBaseY + 0.098, zCenter + dz)
            );
          }
        }
      }
    }

    const addMerged = (geometries, material, castShadow, receiveShadow) => {
      if (geometries.length === 0) return;
      const merged = BufferGeometryUtils.mergeGeometries(geometries, false);
      for (const g of geometries) g.dispose();
      const mesh = new THREE.Mesh(merged, material);
      mesh.castShadow = castShadow;
      mesh.receiveShadow = receiveShadow;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      this.scene.add(mesh);
      this.rackMeshes.push(mesh);
    };

    addMerged(uprightParts, this.sharedMaterials.upright, true, true);
    addMerged(beamParts, this.sharedMaterials.beam, true, true);
    addMerged(palletParts, this.sharedMaterials.pallet, true, true);
    addMerged(padParts, this.sharedMaterials.aislePad, false, true);
  }

  _slotWorldPosition(rowIdx, colIdx, shelfLevel, subIdx, subCount) {
    const totalWidth = this.colsCount * BAY_WIDTH;
    const xStart = -totalWidth / 2;
    const zStart = -((this.rowsCount - 1) * ROW_SPACING) / 2;

    const bayCenterX = xStart + (colIdx + 0.5) * BAY_WIDTH;
    const usableW = BAY_WIDTH - 0.58;
    const slotW = usableW / Math.max(1, subCount);
    const xOffset = (subIdx - (subCount - 1) / 2) * slotW;

    const levelIdx = Math.max(0, Math.min(2, (Number(shelfLevel) || 1) - 1));
    const palletTopY = SHELF_Y[levelIdx] + 0.042 + PALLET_HEIGHT;
    const zCenter = zStart + rowIdx * ROW_SPACING;

    return {
      x: bayCenterX + xOffset,
      baseY: palletTopY,
      z: zCenter,
      maxCrateW: Math.min(1.52, slotW - 0.1),
      maxCrateD: RACK_DEPTH - 0.28,
    };
  }

  _computeCrateDimensions(product, slot) {
    const isEmpty = product.status === "out_of_stock" || product.stock_qty <= 0;
    const target = Math.max(1, Number(product.target_stock) || 1);
    const fillRatio = THREE.MathUtils.clamp((Number(product.stock_qty) || 0) / target, 0, 1);
    const height = isEmpty ? 0.68 : 0.46 + fillRatio * 0.44;
    const width = Math.max(0.42, slot.maxCrateW * (isEmpty ? 0.92 : 0.96));
    const depth = slot.maxCrateD * (isEmpty ? 0.9 : 0.94);
    return { width, height, depth, isEmpty };
  }

  _createCrateMaterial(status) {
    const style = STATUS_STYLE[status] || STATUS_STYLE.in_stock;
    const isEmpty = status === "out_of_stock";

    const fillMat = new THREE.MeshStandardMaterial({
      color: style.color,
      roughness: isEmpty ? 0.9 : 0.48,
      metalness: 0.04,
      transparent: isEmpty,
      opacity: isEmpty ? 0.22 : 1.0,
      depthWrite: !isEmpty,
      emissive: new THREE.Color(style.emissive),
      emissiveIntensity: 0,
    });

    const edgeMat = new THREE.LineBasicMaterial({
      color: style.edge,
      transparent: isEmpty,
      opacity: isEmpty ? 0.85 : 0.9,
    });

    return { fillMat, edgeMat, isEmpty };
  }

  syncProducts(products) {
    if (!this.supported) return;

    // Determine required rack grid bounds (minimum 3 rows A-C x 4 bays 01-04)
    let neededRows = 3;
    let neededCols = 4;
    const grouped = new Map();

    for (const product of products) {
      const parsed = parseBayCode(product.bay_code);
      neededRows = Math.max(neededRows, parsed.rowIdx + 1);
      neededCols = Math.max(neededCols, parsed.colIdx + 1);
      const level = Math.max(1, Math.min(3, Number(product.shelf_level) || 1));
      const slotKey = `${parsed.rowIdx}:${parsed.colIdx}:${level}`;
      if (!grouped.has(slotKey)) grouped.set(slotKey, []);
      grouped.get(slotKey).push({ product, parsed, level });
    }

    if (neededRows !== this.rowsCount || neededCols !== this.colsCount) {
      this._buildRackStructure(neededRows, neededCols);
    }

    const activeIds = new Set(products.map((p) => p.id));

    // Remove deleted crates and dispose their per-crate materials
    for (const [id, entry] of this.crates.entries()) {
      if (!activeIds.has(id)) {
        this.scene.remove(entry.mesh);
        entry.material.dispose();
        entry.edgeMaterial.dispose();
        entry.edges.dispose();
        entry.mesh.dispose();
        this.crates.delete(id);
        if (this.selectedId === id) this.selectedId = null;
        if (this.hoveredId === id) this.hoveredId = null;
      }
    }

    // Create or smoothly update crates
    for (const list of grouped.values()) {
      list.sort((a, b) => a.product.id - b.product.id);
      const subCount = list.length;

      list.forEach(({ product, parsed, level }, subIdx) => {
        const slot = this._slotWorldPosition(
          parsed.rowIdx,
          parsed.colIdx,
          level,
          subIdx,
          subCount
        );
        const dims = this._computeCrateDimensions(product, slot);
        const style = STATUS_STYLE[product.status] || STATUS_STYLE.in_stock;

        const existing = this.crates.get(product.id);
        if (existing) {
          existing.product = product;
          existing.basePos.set(slot.x, slot.baseY, slot.z);
          existing.targetScale.set(dims.width, dims.height, dims.depth);
          existing.targetColor.setHex(style.color);
          existing.targetEdgeColor.setHex(style.edge);
          existing.targetEmissive.setHex(style.emissive);

          // Swap material cleanly when toggling between solid and translucent ghost
          if (existing.isEmpty !== dims.isEmpty) {
            const { fillMat, edgeMat, isEmpty } = this._createCrateMaterial(product.status);
            existing.material.dispose();
            existing.edgeMaterial.dispose();
            existing.material = fillMat;
            existing.edgeMaterial = edgeMat;
            existing.mesh.material = fillMat;
            existing.edges.material = edgeMat;
            existing.mesh.castShadow = !isEmpty;
            existing.isEmpty = isEmpty;
          }
          existing.mesh.userData.product = product;
        } else {
          const { fillMat, edgeMat, isEmpty } = this._createCrateMaterial(product.status);
          const mesh = new THREE.Mesh(this.unitBoxGeo, fillMat);
          mesh.castShadow = !isEmpty;
          mesh.receiveShadow = true;
          mesh.layers.enable(1); // Layer 1 for fast raycast picking while staying on Layer 0
          mesh.userData = { productId: product.id, product };

          const edges = new THREE.LineSegments(this.unitEdgesGeo, edgeMat);
          edges.scale.setScalar(1.003);
          mesh.add(edges);

          const startScaleY = this.reducedMotion ? dims.height : 0.04;
          mesh.scale.set(dims.width, startScaleY, dims.depth);
          mesh.position.set(slot.x, slot.baseY + startScaleY / 2, slot.z);

          this.scene.add(mesh);

          this.crates.set(product.id, {
            product,
            mesh,
            edges,
            material: fillMat,
            edgeMaterial: edgeMat,
            isEmpty,
            basePos: new THREE.Vector3(slot.x, slot.baseY, slot.z),
            currentScale: new THREE.Vector3(dims.width, startScaleY, dims.depth),
            targetScale: new THREE.Vector3(dims.width, dims.height, dims.depth),
            targetColor: new THREE.Color(style.color),
            targetEdgeColor: new THREE.Color(style.edge),
            targetEmissive: new THREE.Color(style.emissive),
          });
        }
      });
    }

    this.pickableMeshes = Array.from(this.crates.values(), (entry) => entry.mesh);
    this._updateTooltipContent();
  }

  selectProduct(productId, { focusCamera = false } = {}) {
    this.selectedId = productId ?? null;
    this._updateTooltipContent();

    if (focusCamera && productId != null && this.crates.has(productId)) {
      const entry = this.crates.get(productId);
      const target = new THREE.Vector3(
        entry.basePos.x,
        entry.basePos.y + entry.targetScale.y * 0.5,
        entry.basePos.z
      );

      // Keep comfortable viewing direction while bringing target smoothly into center
      const dir = this.camera.position.clone().sub(this.controls.target);
      const dist = THREE.MathUtils.clamp(dir.length(), 6.5, 11.5);
      if (dir.lengthSq() < 0.01) dir.set(1, 0.75, 1);
      dir.normalize().multiplyScalar(dist);
      const nextPos = target.clone().add(dir);
      nextPos.y = Math.max(nextPos.y, 2.2);

      this.cameraTween = { target, position: nextPos };
    }
  }

  hoverProduct(productId) {
    if (this.hoveredId === (productId ?? null)) return;
    this.hoveredId = productId ?? null;
    this._updateTooltipContent();
  }

  zoomIn() {
    if (!this.supported) return;
    const offset = this.camera.position.clone().sub(this.controls.target);
    const dist = Math.max(this.controls.minDistance, offset.length() * 0.78);
    offset.normalize().multiplyScalar(dist);
    this.cameraTween = {
      target: this.controls.target.clone(),
      position: this.controls.target.clone().add(offset),
    };
  }

  zoomOut() {
    if (!this.supported) return;
    const offset = this.camera.position.clone().sub(this.controls.target);
    const dist = Math.min(this.controls.maxDistance, offset.length() * 1.28);
    offset.normalize().multiplyScalar(dist);
    this.cameraTween = {
      target: this.controls.target.clone(),
      position: this.controls.target.clone().add(offset),
    };
  }

  resetView() {
    if (!this.supported) return;
    this.cameraTween = {
      target: DEFAULT_CAMERA_TARGET.clone(),
      position: DEFAULT_CAMERA_POS.clone(),
    };
  }

  mountTo(containerEl) {
    if (!containerEl || this.stageEl.parentElement === containerEl) {
      this.handleResize();
      return;
    }
    containerEl.appendChild(this.stageEl);
    this.handleResize();
  }

  get isRunning() {
    return this._loopRunning;
  }

  _startLoop() {
    if (!this.supported || this._disposed || this._loopRunning) return;
    this.timer.update();
    this._loopRunning = true;
    this.renderer.setAnimationLoop(this._animateLoop);
  }

  _stopLoop() {
    if (!this.supported || !this._loopRunning) return;
    this._loopRunning = false;
    this.renderer.setAnimationLoop(null);
  }

  setPaused(paused) {
    if (!this.supported || this._disposed) return;
    const nextPaused = Boolean(paused);
    if (this.paused === nextPaused && this._loopRunning === !nextPaused) return;
    this.paused = nextPaused;
    if (nextPaused) {
      this._stopLoop();
    } else {
      this.handleResize();
      this._startLoop();
    }
  }

  handleResize() {
    if (!this.supported) return;
    const width = this.stageEl.clientWidth;
    const height = this.stageEl.clientHeight;
    if (width <= 0 || height <= 0) return;

    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height, false);
  }

  _setPointerFromEvent(event) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    this._pointerNDC.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1
    );
    return true;
  }

  _pickAtEvent(event) {
    if (!this._setPointerFromEvent(event) || this.pickableMeshes.length === 0) {
      return null;
    }
    this.raycaster.setFromCamera(this._pointerNDC, this.camera);
    const hits = this.raycaster.intersectObjects(this.pickableMeshes, false);
    if (hits.length === 0) return null;
    return hits[0].object.userData.productId ?? null;
  }

  _bindEvents() {
    const dom = this.renderer.domElement;

    this._onPointerDown = (event) => {
      if (this.paused || event.button !== 0) return;
      this.isPointerDown = true;
      this.pointerDownPos.x = event.clientX;
      this.pointerDownPos.y = event.clientY;
    };

    this._onPointerMove = (event) => {
      if (this.paused) return;
      const hitId = this._pickAtEvent(event);
      dom.style.cursor = hitId != null ? "pointer" : "grab";
      if (hitId !== this.hoveredId) {
        this.hoveredId = hitId;
        this._updateTooltipContent();
        this.onHover(hitId);
      }
    };

    this._onPointerUp = (event) => {
      if (this.paused || !this.isPointerDown) return;
      this.isPointerDown = false;
      const dx = event.clientX - this.pointerDownPos.x;
      const dy = event.clientY - this.pointerDownPos.y;
      if (Math.hypot(dx, dy) > 5) return; // Ignore orbit drag

      const hitId = this._pickAtEvent(event);
      if (hitId != null) {
        this.selectProduct(hitId, { focusCamera: false });
        this.onSelect(hitId);
      }
    };

    this._onPointerLeave = () => {
      this.isPointerDown = false;
      dom.style.cursor = "default";
      if (this.hoveredId !== null) {
        this.hoveredId = null;
        this._updateTooltipContent();
        this.onHover(null);
      }
    };

    dom.addEventListener("pointerdown", this._onPointerDown);
    dom.addEventListener("pointermove", this._onPointerMove);
    dom.addEventListener("pointerup", this._onPointerUp);
    dom.addEventListener("pointerleave", this._onPointerLeave);

    this._resizeObserver = new ResizeObserver(() => this.handleResize());
    this._resizeObserver.observe(this.stageEl);
  }

  _updateTooltipContent() {
    if (!this.tooltipEl) return;
    const activeId = this.hoveredId ?? this.selectedId;
    const entry = activeId != null ? this.crates.get(activeId) : null;
    if (!entry) {
      this.tooltipEl.hidden = true;
      return;
    }
    const p = entry.product;
    this.tooltipTitleEl.textContent = `Bay ${p.bay_code} • ${p.sku}`;
    const unitWord = p.stock_qty === 1 ? "unit" : "units";
    this.tooltipSubEl.textContent = `(${p.stock_qty} ${unitWord})`;
    this.tooltipEl.hidden = false;
  }

  _updateTooltipPosition() {
    if (!this.tooltipEl || this.tooltipEl.hidden) return;
    const activeId = this.hoveredId ?? this.selectedId;
    const entry = activeId != null ? this.crates.get(activeId) : null;
    if (!entry) {
      this.tooltipEl.hidden = true;
      return;
    }

    const width = this.stageEl.clientWidth;
    const height = this.stageEl.clientHeight;
    if (width <= 0 || height <= 0) return;

    this._scratchVec.set(
      entry.mesh.position.x,
      entry.basePos.y + entry.currentScale.y + 0.14,
      entry.mesh.position.z
    );
    this._scratchVec.project(this.camera);

    if (this._scratchVec.z < -1 || this._scratchVec.z > 1) {
      this.tooltipEl.style.opacity = "0";
      return;
    }

    const rawX = ((this._scratchVec.x + 1) / 2) * width;
    const rawY = ((-this._scratchVec.y + 1) / 2) * height;
    const clampedX = THREE.MathUtils.clamp(rawX, 92, Math.max(92, width - 92));
    const clampedY = THREE.MathUtils.clamp(rawY, 54, Math.max(54, height - 18));

    this.tooltipEl.style.opacity = "1";
    this.tooltipEl.style.left = `${clampedX.toFixed(1)}px`;
    this.tooltipEl.style.top = `${clampedY.toFixed(1)}px`;
  }

  _animate() {
    this.timer.update();
    if (this.paused) return;

    const delta = Math.min(this.timer.getDelta(), 0.1);
    const dampRate = this.reducedMotion ? 60 : 9;

    // Smooth camera focus / zoom / reset tween
    if (this.cameraTween) {
      const alpha = 1 - Math.exp(-dampRate * 0.75 * delta);
      this.controls.target.lerp(this.cameraTween.target, alpha);
      this.camera.position.lerp(this.cameraTween.position, alpha);
      if (
        this.controls.target.distanceToSquared(this.cameraTween.target) < 0.0004 &&
        this.camera.position.distanceToSquared(this.cameraTween.position) < 0.0009
      ) {
        this.controls.target.copy(this.cameraTween.target);
        this.camera.position.copy(this.cameraTween.position);
        this.cameraTween = null;
      }
    }

    this.controls.update(delta);

    // Smooth crate scale, hover/select highlight, and status color transitions
    const colorAlpha = 1 - Math.exp(-dampRate * delta);
    for (const [id, entry] of this.crates.entries()) {
      const isSelected = id === this.selectedId;
      const isHovered = id === this.hoveredId;
      const accentScale = isSelected ? 1.07 : isHovered ? 1.045 : 1.0;

      const tx = entry.targetScale.x * accentScale;
      const ty = entry.targetScale.y * accentScale;
      const tz = entry.targetScale.z * accentScale;

      entry.currentScale.x = THREE.MathUtils.damp(entry.currentScale.x, tx, dampRate, delta);
      entry.currentScale.y = THREE.MathUtils.damp(entry.currentScale.y, ty, dampRate, delta);
      entry.currentScale.z = THREE.MathUtils.damp(entry.currentScale.z, tz, dampRate, delta);

      entry.mesh.scale.copy(entry.currentScale);
      entry.mesh.position.set(
        THREE.MathUtils.damp(entry.mesh.position.x, entry.basePos.x, dampRate, delta),
        entry.basePos.y + entry.currentScale.y * 0.5,
        THREE.MathUtils.damp(entry.mesh.position.z, entry.basePos.z, dampRate, delta)
      );

      entry.material.color.lerp(entry.targetColor, colorAlpha);
      entry.edgeMaterial.color.lerp(entry.targetEdgeColor, colorAlpha);
      entry.material.emissive.lerp(entry.targetEmissive, colorAlpha);

      const targetEmissiveIntensity = isSelected ? 0.28 : isHovered ? 0.16 : 0.0;
      entry.material.emissiveIntensity = THREE.MathUtils.damp(
        entry.material.emissiveIntensity,
        targetEmissiveIntensity,
        dampRate,
        delta
      );
    }

    this.renderer.render(this.scene, this.camera);
    this._updateTooltipPosition();
  }

  dispose() {
    if (!this.supported || this._disposed) return;

    this._disposed = true;
    this._stopLoop();
    this.timer.dispose();
    this.controls.dispose();

    if (this._resizeObserver) this._resizeObserver.disconnect();

    const dom = this.renderer.domElement;
    dom.removeEventListener("pointerdown", this._onPointerDown);
    dom.removeEventListener("pointermove", this._onPointerMove);
    dom.removeEventListener("pointerup", this._onPointerUp);
    dom.removeEventListener("pointerleave", this._onPointerLeave);

    for (const entry of this.crates.values()) {
      this.scene.remove(entry.mesh);
      entry.material.dispose();
      entry.edgeMaterial.dispose();
      entry.edges.dispose();
      entry.mesh.dispose();
    }
    this.crates.clear();

    this._disposeRackStructure();

    this.unitBoxGeo.dispose();
    this.unitEdgesGeo.dispose();
    for (const mat of Object.values(this.sharedMaterials)) {
      mat.dispose();
    }

    if (this._floor) {
      this._floor.geometry.dispose();
      this._floor.material.dispose();
      this._floor.dispose();
    }
    if (this._grid) {
      this._grid.geometry.dispose();
      this._grid.material.dispose();
    }
    if (this._envRT) {
      this._envRT.dispose();
    }

    this.renderer.dispose();
  }
}
