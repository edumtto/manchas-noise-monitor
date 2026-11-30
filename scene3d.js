// 3D scene backgrounds (classroom, forest) rendered with three.js.
// Each scene is a model in backgrounds/3D (editable in Blender, see README).
// This file loads it, applies the cartoon look (toon shading + outlines) and adds
// the live parts, found by object name: drifting clouds, swaying lamps and trees,
// spinning globe, dust or falling leaves, and lights.
// three.js loads lazily the first time a scene is shown; until it is ready
// (or if WebGL or the model is unavailable) the flat image behind the canvas stays visible.
(function () {
    const THREE_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js';
    const GLTF_LOADER_SRC = 'https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/loaders/GLTFLoader.js';
    const OUTLINE_COLOR = 0x3a2a1f;

    // Object-name prefixes from the model that get special treatment
    const NO_OUTLINE = [
        'Floor', 'Ceiling', 'Rug', 'WindowGlass', 'ChalkboardFace', 'ShelfBack', 'GlobeStem', 'GlobeSphere',
        'GlobeRing', 'LampCord', 'LampShade', 'LampBulb', 'Paper', 'StickyNote', 'CupPencil',
        'Sky', 'Cloud_', 'Ground', 'Path', 'Hill_', 'Grass', 'Flowers',
    ];
    // Lamps would throw a sun shadow across the chalkboard
    const NO_SHADOW_CAST = [
        'Floor', 'Ceiling', 'Wall_', 'Window', 'Rug', 'Lamp_', 'ChalkboardFace',
        'Sky', 'Cloud_', 'Ground', 'Path', 'Hill_', 'Flowers',
    ];
    const UNLIT = ['LampBulb', 'WindowGlass', 'Sky', 'Cloud_'];
    const SMOOTH_SHADED = ['ChalkboardFace'];
    // Rounded objects have no sharp edges to outline, so they get a silhouette outline instead
    const SILHOUETTE_OUTLINE = ['Rock'];

    // Lighting for rooms, and for outdoor scenes (models with a `Sky` object)
    const LOOKS = {
        indoor: {
            background: 0xf2dcb9,
            hemisphere: [0xfff4e2, 0xb08356, 0.5],
            ambient: 0.08,
            sun: { color: 0xfff0d8, intensity: 0.42, position: [-5, 7, 8], target: [0.5, 0, 1], reach: 8 },
        },
        outdoor: {
            background: 0xe2f3fc, // the sky's horizon color, which the fog fades into
            fog: { near: 18, far: 75 },
            hemisphere: [0xe6f5ff, 0x6f9a3c, 0.55],
            ambient: 0.1,
            sun: { color: 0xfff3dc, intensity: 0.5, position: [-8, 12, 9], target: [0, 0, -3], reach: 14 },
        },
    };
    const CLOUD_RANGE = 60; // clouds drift right and wrap around past this distance from the centre

    // Manchas stands in the room as a flat cutout of the current pose image (see setupMascot)
    const MASCOT_HEIGHT = 1.0; // metres from floor to ear tips, sitting cross-legged: about a seated person
    const MASCOT_DEFAULT_SPOT = { x: 0.3, z: 3.0 }; // front half of the rug; a `MascotSpot` object in the model overrides it
    // Pose images share a 944x1126 canvas; the character spans rows 19-1087
    const MASCOT_IMAGE = { width: 944, height: 1126, top: 19, bottom: 1087 };
    // Bottom of the shirt, as a fraction of his height from the floor (the flat mascot's
    // --mascot-waist line). Breathing stretches him above it; below it he stays planted.
    const MASCOT_WAIST = 0.34;
    // Where the Zzz start, as a fraction of the image (matches the flat layout's offset)
    const MASCOT_ZZZ_POINT = { u: 0.62, v: 0.45 };
    // The camera is framed so the 3D Manchas covers the same part of the screen as the
    // flat 2D one (measured from the hidden flat mascot, so it adapts to any screen size)
    const CAMERA_FOV = 60; // wide enough to keep the room in view with the camera close to him
    const CAMERA_HEIGHT = 0.65; // metres, about his eye level, so the view takes in the wall above him
    // The flat character's usual share of the screen, if it can't be measured
    const DEFAULT_FLAT_MASCOT = { top: 0.31, height: 0.51 };

    let threeLoading = null;
    let canvas = null;
    let renderer = null;
    let scene = null;
    let camera = null;
    let world = null;
    let frameId = null;
    let active = false;
    let lastTime = 0;
    let host = null;
    let currentModel = null; // model the scene was built from
    let requestedModel = null; // latest model asked for by start()
    let framing = null; // camera rest position, look-at target and distance to Manchas
    const pointer = { x: 0, y: 0, tx: 0, ty: 0 };
    const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    function loadScript(src) {
        return new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = src;
            script.onload = resolve;
            script.onerror = () => reject(new Error('Failed to load ' + src));
            document.head.appendChild(script);
        });
    }

    function loadThree() {
        if (!threeLoading) {
            threeLoading = (window.THREE ? Promise.resolve() : loadScript(THREE_SRC))
                .then(() => (THREE.GLTFLoader ? null : loadScript(GLTF_LOADER_SRC)))
                .catch((e) => {
                    threeLoading = null;
                    throw e;
                });
        }
        return threeLoading;
    }

    function loadModel(src) {
        return new Promise((resolve, reject) => new THREE.GLTFLoader().load(src, resolve, undefined, reject));
    }

    // ---------- Texture helpers ----------

    function canvasTexture(width, height, draw) {
        const c = document.createElement('canvas');
        c.width = width;
        c.height = height;
        draw(c.getContext('2d'), width, height);
        const tex = new THREE.CanvasTexture(c);
        tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
        return tex;
    }

    function skyTexture() {
        const tex = canvasTexture(1024, 512, (ctx, w, h) => {
            const grad = ctx.createLinearGradient(0, 0, 0, h);
            grad.addColorStop(0, '#93cdf1');
            grad.addColorStop(1, '#e1f2fb');
            ctx.fillStyle = grad;
            ctx.fillRect(0, 0, w, h);
            ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
            const clouds = [[120, 110], [430, 210], [760, 90], [900, 330], [260, 380]];
            clouds.forEach(([cx, cy]) => {
                for (let i = 0; i < 5; i++) {
                    ctx.beginPath();
                    ctx.ellipse(cx + (i - 2) * 26, cy + (i % 2) * -12, 38, 24, 0, 0, Math.PI * 2);
                    ctx.fill();
                }
            });
        });
        tex.wrapS = THREE.RepeatWrapping;
        return tex;
    }

    function leafTexture() {
        return canvasTexture(64, 64, (ctx, w, h) => {
            ctx.fillStyle = '#ffffff';
            ctx.beginPath();
            ctx.moveTo(w / 2, 2);
            ctx.quadraticCurveTo(w - 6, h / 2, w / 2, h - 2);
            ctx.quadraticCurveTo(6, h / 2, w / 2, 2);
            ctx.fill();
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.25)';
            ctx.lineWidth = 3;
            ctx.beginPath();
            ctx.moveTo(w / 2, 8);
            ctx.lineTo(w / 2, h - 6);
            ctx.stroke();
        });
    }

    function glowTexture() {
        return canvasTexture(128, 128, (ctx, w, h) => {
            const g = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
            g.addColorStop(0, 'rgba(255,240,200,1)');
            g.addColorStop(0.4, 'rgba(255,220,160,0.35)');
            g.addColorStop(1, 'rgba(255,220,160,0)');
            ctx.fillStyle = g;
            ctx.fillRect(0, 0, w, h);
        });
    }

    // ---------- Scene setup ----------

    // True when the object, or one of its parents, is named with one of the prefixes
    function matchesName(object, prefixes) {
        for (let o = object; o; o = o.parent) {
            if (prefixes.some((p) => o.name.startsWith(p))) return true;
        }
        return false;
    }

    // Swap the model's PBR materials for the cartoon look, keeping the colors and textures
    // set in Blender. The model stores linear colors; the app renders in sRGB space.
    function styleModel(model) {
        const gradientMap = new THREE.DataTexture(new Uint8Array([120, 195, 255]), 3, 1, THREE.LuminanceFormat);
        gradientMap.minFilter = gradientMap.magFilter = THREE.NearestFilter;
        gradientMap.generateMipmaps = false;
        gradientMap.needsUpdate = true;
        const lineMaterial = new THREE.LineBasicMaterial({ color: OUTLINE_COLOR });
        // Back faces pushed out along the normals, by an amount that grows with distance
        // so the outline stays about 1.5px wide on screen
        const silhouetteMaterial = new THREE.MeshBasicMaterial({ color: OUTLINE_COLOR, side: THREE.BackSide });
        silhouetteMaterial.onBeforeCompile = (shader) => {
            shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
                transformed += normal * 0.002 * -(modelViewMatrix * vec4(transformed, 1.0)).z;`);
        };
        const converted = new Map();

        function convert(source, mesh) {
            const kind = matchesName(mesh, UNLIT) ? 'unlit' : matchesName(mesh, SMOOTH_SHADED) ? 'smooth' : 'toon';
            const key = source.uuid + kind;
            if (!converted.has(key)) {
                if (source.map) {
                    source.map.encoding = THREE.LinearEncoding;
                    source.map.anisotropy = renderer.capabilities.getMaxAnisotropy();
                }
                const params = {
                    name: source.name,
                    color: source.color.clone().convertLinearToSRGB(),
                    map: source.map,
                    transparent: source.transparent,
                    opacity: source.opacity,
                    alphaTest: source.alphaTest,
                    side: source.side,
                };
                // The sky and clouds already are the far-away color, so fog would wash them out
                const material = kind === 'unlit' ? new THREE.MeshBasicMaterial(Object.assign(params, { fog: false }))
                    : kind === 'smooth' ? new THREE.MeshLambertMaterial(params)
                    : new THREE.MeshToonMaterial(Object.assign(params, { gradientMap }));
                converted.set(key, material);
            }
            return converted.get(key);
        }

        // Blender may export its default camera and lights; the app brings its own
        const extras = [];
        model.traverse((o) => { if (o.isLight || o.isCamera) extras.push(o); });
        extras.forEach((o) => o.parent.remove(o));

        const meshes = [];
        model.traverse((o) => { if (o.isMesh) meshes.push(o); });
        meshes.forEach((mesh) => {
            mesh.material = Array.isArray(mesh.material)
                ? mesh.material.map((m) => convert(m, mesh))
                : convert(mesh.material, mesh);
            mesh.castShadow = !matchesName(mesh, NO_SHADOW_CAST);
            mesh.receiveShadow = true;
            if (matchesName(mesh, SILHOUETTE_OUTLINE)) {
                mesh.add(new THREE.Mesh(mesh.geometry, silhouetteMaterial));
            } else if (!matchesName(mesh, NO_OUTLINE)) {
                mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry, 25), lineMaterial));
            }
        });
    }

    // Objects whose own name starts with the prefix (not their children, which may share it)
    function findByPrefix(root, prefix) {
        const found = [];
        (function visit(o) {
            if (o.name.startsWith(prefix)) found.push(o);
            else o.children.forEach(visit);
        })(root);
        return found;
    }

    function buildScene(gltf) {
        scene = new THREE.Scene();
        const model = gltf.scene;
        const outdoor = findByPrefix(model, 'Sky').length > 0;
        const look = outdoor ? LOOKS.outdoor : LOOKS.indoor;
        scene.background = new THREE.Color(look.background);
        if (look.fog) scene.fog = new THREE.Fog(look.background, look.fog.near, look.fog.far);

        styleModel(model);
        scene.add(model);
        scene.updateMatrixWorld(true);

        const animated = {
            lamps: [], globe: model.getObjectByName('GlobeSphere'), windowSkies: [], motes: null,
            clouds: [], trees: [], leaves: [],
        };
        const glowTex = glowTexture();

        // Window glass shows a slowly drifting sky, with a patch of sunlight on the floor
        const sky = skyTexture();
        const glassMeshes = [];
        model.traverse((o) => { if (o.isMesh && o.name.startsWith('WindowGlass')) glassMeshes.push(o); });
        glassMeshes.forEach((glass, i) => {
            const glassTex = sky.clone();
            glassTex.needsUpdate = true;
            glassTex.repeat.set(0.45, 1);
            glassTex.offset.x = i * 0.5;
            animated.windowSkies.push(glassTex);
            glass.material = new THREE.MeshBasicMaterial({ map: glassTex });

            const bounds = new THREE.Box3().setFromObject(glass);
            const pool = new THREE.Mesh(
                new THREE.PlaneGeometry((bounds.max.x - bounds.min.x) * 1.1, 2.6),
                new THREE.MeshBasicMaterial({ map: glowTex, color: 0xfff3d6, transparent: true, opacity: 0.35, depthWrite: false, blending: THREE.AdditiveBlending })
            );
            pool.rotation.x = -Math.PI / 2;
            pool.rotation.z = 0.35;
            pool.position.set((bounds.min.x + bounds.max.x) / 2 + 0.6, 0.015, bounds.max.z + 1.6);
            scene.add(pool);
        });

        // Pendant lamps sway around their group origin; glow and light sit at the bulb
        const lampPivots = [];
        model.traverse((o) => { if (o.name.startsWith('Lamp_')) lampPivots.push(o); });
        lampPivots.forEach((pivot) => {
            let bulbPos = new THREE.Vector3(0, -1.5, 0);
            pivot.traverse((o) => {
                if (o.isMesh && o.name.startsWith('LampBulb')) bulbPos = pivot.worldToLocal(o.getWorldPosition(new THREE.Vector3()));
            });
            const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color: 0xffe2a8, transparent: true, opacity: 0.55, depthWrite: false, blending: THREE.AdditiveBlending }));
            glow.scale.set(0.9, 0.9, 1);
            glow.position.copy(bulbPos).y -= 0.05;
            pivot.add(glow);
            const light = new THREE.PointLight(0xffd7a0, 0.2, 6);
            light.position.copy(bulbPos).y -= 0.12;
            pivot.add(light);
            animated.lamps.push({ pivot, base: pivot.rotation.clone(), phase: Math.random() * Math.PI * 2 });
        });

        if (!outdoor) {
            // Dust motes drifting through the window light
            const moteCount = 90;
            const motePositions = new Float32Array(moteCount * 3);
            for (let i = 0; i < moteCount; i++) {
                motePositions[i * 3] = (Math.random() - 0.5) * 11;
                motePositions[i * 3 + 1] = 0.5 + Math.random() * 3.6;
                motePositions[i * 3 + 2] = 0.5 + Math.random() * 5;
            }
            const moteGeometry = new THREE.BufferGeometry();
            moteGeometry.setAttribute('position', new THREE.BufferAttribute(motePositions, 3));
            const motes = new THREE.Points(moteGeometry, new THREE.PointsMaterial({
                map: glowTex, color: 0xfff1d0, size: 0.06, transparent: true, opacity: 0.7, depthWrite: false, blending: THREE.AdditiveBlending,
            }));
            scene.add(motes);
            animated.motes = motes;
        }

        // Clouds drift across the sky; trees sway gently around their base
        animated.clouds = findByPrefix(model, 'Cloud_').map((cloud) => ({ cloud, speed: 0.12 + Math.random() * 0.1 }));
        animated.trees = findByPrefix(model, 'Tree_').map((pivot) => ({ pivot, base: pivot.rotation.clone(), phase: Math.random() * Math.PI * 2 }));

        animated.mascot = setupMascot(model);

        if (outdoor) {
            // A few leaves fluttering down around Manchas
            const spot = animated.mascot.anchor.position;
            const leafMap = leafTexture();
            const leafColors = [0x6f9e3a, 0x8cb64b, 0xb9c94a, 0x4f8a33];
            for (let i = 0; i < 16; i++) {
                const leaf = new THREE.Mesh(
                    new THREE.PlaneGeometry(0.07, 0.1),
                    new THREE.MeshLambertMaterial({ map: leafMap, color: leafColors[i % leafColors.length], transparent: true, alphaTest: 0.3, side: THREE.DoubleSide })
                );
                leaf.position.set(spot.x + (Math.random() - 0.5) * 8, Math.random() * 4.5, spot.z - 4 + Math.random() * 5);
                scene.add(leaf);
                animated.leaves.push({ leaf, spot, phase: Math.random() * Math.PI * 2, speed: 0.18 + Math.random() * 0.12 });
            }
        }

        // Lighting
        const [skyColor, groundColor, hemiIntensity] = look.hemisphere;
        scene.add(new THREE.HemisphereLight(skyColor, groundColor, hemiIntensity));
        scene.add(new THREE.AmbientLight(0xffffff, look.ambient));
        const sun = new THREE.DirectionalLight(look.sun.color, look.sun.intensity);
        sun.position.set(...look.sun.position);
        sun.target.position.set(...look.sun.target);
        sun.castShadow = true;
        sun.shadow.mapSize.set(2048, 2048);
        sun.shadow.camera.left = -look.sun.reach;
        sun.shadow.camera.right = look.sun.reach;
        sun.shadow.camera.top = look.sun.reach * 0.75;
        sun.shadow.camera.bottom = -look.sun.reach * 0.75;
        sun.shadow.camera.near = 1;
        sun.shadow.camera.far = look.sun.reach * 3;
        sun.shadow.bias = -0.0008;
        scene.add(sun);
        scene.add(sun.target);

        return animated;
    }

    // ---------- Mascot ----------

    // Mirrors the page's mascot <img>: its src picks the pose texture and its class
    // ("sleeping" / "awake") picks the breathing or wake-up jolt animation.
    function setupMascot(model) {
        const img = host.querySelector('#mascot');
        const zzz = host.querySelector('#sleepAnimation');
        const imgH = MASCOT_HEIGHT * MASCOT_IMAGE.height / (MASCOT_IMAGE.bottom - MASCOT_IMAGE.top);
        const imgW = imgH * MASCOT_IMAGE.width / MASCOT_IMAGE.height;
        const footY = imgH * (MASCOT_IMAGE.height - MASCOT_IMAGE.bottom) / MASCOT_IMAGE.height;

        const spot = model.getObjectByName('MascotSpot');
        const anchor = new THREE.Group();
        if (spot) spot.getWorldPosition(anchor.position);
        else anchor.position.set(MASCOT_DEFAULT_SPOT.x, 0, MASCOT_DEFAULT_SPOT.z);
        scene.add(anchor);

        // Plane with its origin at the character's feet, in rows so it can bend
        const geometry = new THREE.PlaneGeometry(imgW, imgH, 1, 40);
        geometry.translate(0, imgH / 2 - footY, 0);
        const material = new THREE.MeshBasicMaterial({ transparent: true, alphaTest: 0.05 });
        const figure = new THREE.Mesh(geometry, material);
        figure.castShadow = true;
        figure.renderOrder = 1; // after his contact shadow, so it never darkens his feet
        figure.visible = false; // until the first pose image has loaded
        figure.customDepthMaterial = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, alphaTest: 0.5 });
        const body = bendBody(material, figure.customDepthMaterial);
        anchor.add(figure);

        // Contact shadow on the floor: a wide soft shade with a darker core where he sits
        const blob = new THREE.Mesh(
            new THREE.PlaneGeometry(MASCOT_HEIGHT * 1.05, MASCOT_HEIGHT * 0.36),
            new THREE.MeshBasicMaterial({
                map: canvasTexture(256, 128, (ctx, w, h) => {
                    ctx.setTransform(1, 0, 0, h / w, 0, 0);
                    const soft = ctx.createRadialGradient(w / 2, w / 2, 0, w / 2, w / 2, w / 2);
                    soft.addColorStop(0, 'rgba(30,22,10,0.5)');
                    soft.addColorStop(0.6, 'rgba(30,22,10,0.25)');
                    soft.addColorStop(1, 'rgba(30,22,10,0)');
                    ctx.fillStyle = soft;
                    ctx.fillRect(0, 0, w, w);
                    const core = ctx.createRadialGradient(w / 2, w / 2, 0, w / 2, w / 2, w * 0.3);
                    core.addColorStop(0, 'rgba(25,18,8,0.45)');
                    core.addColorStop(1, 'rgba(25,18,8,0)');
                    ctx.fillStyle = core;
                    ctx.fillRect(0, 0, w, w);
                }),
                transparent: true,
                depthWrite: false,
            })
        );
        blob.rotation.x = -Math.PI / 2;
        // Above rugs and painted ground patches, and a little in front of him so it shows
        blob.position.set(0, 0.045, 0.04);
        anchor.add(blob);

        const loader = new THREE.TextureLoader();
        const textures = new Map();
        const mascot = { img, zzz, anchor, figure, body, jolt: -1, src: null, sleeping: false, imgW, imgH, footY };

        function sync() {
            const src = img.getAttribute('src');
            if (src !== mascot.src) {
                mascot.src = src;
                if (!textures.has(src)) textures.set(src, loader.load(src, () => applyTexture()));
                applyTexture();
            }
            const sleeping = img.classList.contains('sleeping');
            if (!sleeping && img.classList.contains('awake') && mascot.sleeping !== false) mascot.jolt = performance.now() / 1000;
            mascot.sleeping = sleeping;
        }
        function applyTexture() {
            const tex = textures.get(mascot.src);
            if (!tex || !tex.image) return; // keep the previous pose until the new one loads
            tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
            material.map = tex;
            figure.customDepthMaterial.map = tex;
            figure.visible = true;
            material.needsUpdate = true;
            figure.customDepthMaterial.needsUpdate = true;
        }
        img.addEventListener('load', resize); // the flat mascot's size sets the camera framing
        mascot.observer = new MutationObserver(sync);
        mascot.observer.observe(img, { attributes: true, attributeFilter: ['src', 'class'] });
        mascot.sleeping = null;
        sync();
        return mascot;
    }

    // Breathing without lifting off the floor: the cutout stretches up from the waist
    // (uStretch), the chest widens (uWiden) and the head trails a little (uHeadLift).
    // Applied to the figure and to its shadow so both bend the same way.
    function bendBody(...materials) {
        const uniforms = {
            uStretch: { value: 0 },
            uWiden: { value: 0 },
            uHeadLift: { value: 0 },
        };
        const bend = `
            float h = position.y / ${MASCOT_HEIGHT.toFixed(3)};
            float chest = smoothstep(${MASCOT_WAIST.toFixed(3)}, 0.45, h) * (1.0 - smoothstep(0.55, 0.68, h));
            transformed.x *= 1.0 + uWiden * chest;
            transformed.y += uStretch * max(h - ${MASCOT_WAIST.toFixed(3)}, 0.0) * ${MASCOT_HEIGHT.toFixed(3)};
            transformed.y += uHeadLift * smoothstep(0.6, 0.72, h);
        `;
        materials.forEach((material) => {
            material.onBeforeCompile = (shader) => {
                Object.assign(shader.uniforms, uniforms);
                shader.vertexShader = 'uniform float uStretch;\nuniform float uWiden;\nuniform float uHeadLift;\n'
                    + shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\n' + bend);
            };
        });
        return uniforms;
    }

    const lerp = (a, b, f) => a + (b - a) * f;
    const breath = (t) => (1 - Math.cos((t * Math.PI * 2) / 4)) / 2; // 0..1 over a 4s breath

    function updateMascot(t, motion) {
        const m = world.mascot;

        // Turn to face the camera around the vertical axis only, so the feet stay planted
        m.figure.rotation.y = Math.atan2(camera.position.x - m.anchor.position.x, camera.position.z - m.anchor.position.z);

        // Same motion as the flat mascot's sleepBreath / wakeJolt CSS animations, plus a
        // slightly wider chest on each breath and a head that trails the body
        let stretch = 0;
        let widen = 0;
        let headLift = 0;
        const joltT = (t - m.jolt) / 0.5;
        if (motion && joltT >= 0 && joltT < 1) {
            // Squash, then stretch up, still sitting
            stretch = joltT < 0.45 ? lerp(-0.07, 0.07, joltT / 0.45) : lerp(0.07, 0, (joltT - 0.45) / 0.55);
            widen = -0.5 * stretch;
        } else if (motion && m.sleeping) {
            const b = breath(t);
            stretch = 0.03 * b;
            widen = 0.02 * b;
            headLift = 0.012 * MASCOT_HEIGHT * (breath(t - 0.35) - b);
        }
        m.body.uStretch.value = stretch;
        m.body.uWiden.value = widen;
        m.body.uHeadLift.value = headLift;

        // Float the page's Zzz from the 3D mascot's head, scaled to its on-screen size
        m.figure.updateMatrixWorld();
        const rect = canvas.getBoundingClientRect();
        const toScreen = (x, y) => {
            const v = m.figure.localToWorld(new THREE.Vector3(x, y, 0)).project(camera);
            return { x: (v.x + 1) / 2 * rect.width, y: (1 - v.y) / 2 * rect.height };
        };
        const head = toScreen((MASCOT_ZZZ_POINT.u - 0.5) * m.imgW, (1 - MASCOT_ZZZ_POINT.v) * m.imgH - m.footY);
        const top = toScreen(0, MASCOT_HEIGHT);
        const feet = toScreen(0, 0);
        const scale = (feet.y - top.y) / framing.flatHeightPx;
        const box = m.zzz.offsetHeight;
        m.zzz.style.transform = `translate(${head.x}px, ${head.y - box}px) scale(${scale})`;
    }

    // ---------- Runtime ----------

    // Where the flat mascot's character (not its image padding) sits, as fractions of the screen
    function flatMascotBox() {
        const hostRect = host.getBoundingClientRect();
        const img = world.mascot.img;
        const imgHeight = img.offsetHeight; // layout size, ignoring the breathing animation
        if (!imgHeight || !hostRect.height) return DEFAULT_FLAT_MASCOT;
        // The image fills .mascot-figure, so they share a top edge
        const imgTop = img.parentElement.getBoundingClientRect().top - hostRect.top;
        return {
            top: (imgTop + imgHeight * MASCOT_IMAGE.top / MASCOT_IMAGE.height) / hostRect.height,
            height: imgHeight * (MASCOT_IMAGE.bottom - MASCOT_IMAGE.top) / MASCOT_IMAGE.height / hostRect.height,
        };
    }

    // Put the camera in front of Manchas at the distance and aim that make him cover the
    // flat mascot's box. Refined over a few passes because the camera looks down at him.
    function frameCamera() {
        const flat = flatMascotBox();
        const spot = world.mascot.anchor.position;
        const head = new THREE.Vector3(spot.x, MASCOT_HEIGHT, spot.z);
        const feet = new THREE.Vector3(spot.x, 0, spot.z);
        const tanHalfFov = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
        let dist = MASCOT_HEIGHT / (flat.height * 2 * tanHalfFov);
        let targetY = MASCOT_HEIGHT / 2;
        for (let i = 0; i < 8; i++) {
            camera.position.set(spot.x, CAMERA_HEIGHT, spot.z + dist);
            camera.lookAt(spot.x, targetY, spot.z);
            camera.updateMatrixWorld();
            const top = (1 - head.clone().project(camera).y) / 2;
            const bottom = (1 - feet.clone().project(camera).y) / 2;
            dist *= (bottom - top) / flat.height;
            // Too low on screen means aiming lower, which lifts him up
            targetY -= ((top + bottom) / 2 - (flat.top + flat.height / 2)) * 2 * dist * tanHalfFov;
        }
        framing = {
            position: camera.position.clone(),
            target: new THREE.Vector3(spot.x, targetY, spot.z),
            dist,
            flatHeightPx: flat.height * host.getBoundingClientRect().height,
        };
    }

    function resize() {
        if (!renderer || !canvas) return;
        const w = canvas.clientWidth || window.innerWidth;
        const h = canvas.clientHeight || window.innerHeight;
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.fov = CAMERA_FOV;
        camera.updateProjectionMatrix();
        if (world) frameCamera();
    }

    function tick(now) {
        frameId = requestAnimationFrame(tick);
        const t = now / 1000;
        const dt = Math.min(0.05, lastTime ? t - lastTime : 0);
        lastTime = t;

        const motion = reducedMotion ? 0 : 1;
        pointer.x += (pointer.tx - pointer.x) * 0.03;
        pointer.y += (pointer.ty - pointer.y) * 0.03;
        // Gentle drift and pointer parallax, scaled to how close the camera is
        const sway = motion * framing.dist;
        camera.position.set(
            framing.position.x + sway * (Math.sin(t * 0.07) * 0.03 + pointer.x * 0.04),
            framing.position.y + sway * (Math.sin(t * 0.11) * 0.006 - pointer.y * 0.018),
            framing.position.z
        );
        camera.lookAt(framing.target);

        if (motion) {
            world.lamps.forEach(({ pivot, base, phase }) => {
                pivot.rotation.z = base.z + Math.sin(t * 0.6 + phase) * 0.02;
                pivot.rotation.x = base.x + Math.sin(t * 0.45 + phase) * 0.012;
            });
            if (world.globe) world.globe.rotation.y += dt * 0.25;
            world.windowSkies.forEach((tex) => { tex.offset.x += dt * 0.004; });
            if (world.motes) {
                const pos = world.motes.geometry.attributes.position;
                for (let i = 0; i < pos.count; i++) {
                    let y = pos.getY(i) + dt * 0.04;
                    if (y > 4.2) y = 0.4;
                    pos.setY(i, y);
                    pos.setX(i, pos.getX(i) + Math.sin(t * 0.3 + i) * dt * 0.02);
                }
                pos.needsUpdate = true;
            }
            world.clouds.forEach(({ cloud, speed }) => {
                cloud.position.x += dt * speed;
                if (cloud.position.x > CLOUD_RANGE) cloud.position.x -= CLOUD_RANGE * 2;
            });
            world.trees.forEach(({ pivot, base, phase }) => {
                pivot.rotation.z = base.z + Math.sin(t * 0.5 + phase) * 0.006 + Math.sin(t * 1.3 + phase) * 0.002;
            });
            world.leaves.forEach((l) => {
                const { leaf, spot, phase, speed } = l;
                leaf.position.y -= dt * speed;
                leaf.position.x += Math.sin(t * 1.4 + phase) * dt * 0.25;
                leaf.rotation.set(Math.sin(t * 1.1 + phase) * 1.2, t * 0.8 + phase, Math.sin(t * 1.7 + phase) * 0.8);
                if (leaf.position.y < 0.02) {
                    leaf.position.set(spot.x + (Math.random() - 0.5) * 8, 4.5, spot.z - 4 + Math.random() * 5);
                }
            });
        }

        updateMascot(t, motion);
        renderer.render(scene, camera);
    }

    function init(container) {
        host = container;
        canvas = document.createElement('canvas');
        canvas.className = 'scene-canvas';
        canvas.setAttribute('aria-hidden', 'true');
        container.insertBefore(canvas, container.firstChild);

        renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'low-power' });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        renderer.shadowMap.enabled = true;
        renderer.shadowMap.type = THREE.PCFSoftShadowMap;

        camera = new THREE.PerspectiveCamera(CAMERA_FOV, 16 / 9, 0.1, 60);

        window.addEventListener('resize', resize);
        window.addEventListener('pointermove', (e) => {
            pointer.tx = (e.clientX / window.innerWidth) * 2 - 1;
            pointer.ty = (e.clientY / window.innerHeight) * 2 - 1;
        });
    }

    // Show the 3D scene built from `modelSrc` (a .glb), loading it first if needed
    async function start(container, modelSrc) {
        active = true;
        requestedModel = modelSrc;
        try {
            if (modelSrc !== currentModel) {
                // Show the 2D placeholder while the new model loads
                if (canvas) canvas.classList.remove('visible');
                if (host) host.classList.remove('scene-3d-active');
                await loadThree();
                const gltf = await loadModel(modelSrc);
                if (requestedModel !== modelSrc) return; // a newer scene was picked meanwhile
                if (!renderer) init(container);
                if (world) world.mascot.observer.disconnect();
                world = buildScene(gltf);
                currentModel = modelSrc;
            }
            if (!active) return;
        } catch (e) {
            console.warn('3D scene unavailable, using flat background.', e);
            return;
        }
        resize();
        if (frameId === null) {
            lastTime = 0;
            frameId = requestAnimationFrame(tick);
        }
        requestAnimationFrame(() => {
            canvas.classList.add('visible');
            // Swap the flat mascot for the one in the room
            host.classList.add('scene-3d-active');
        });
    }

    function stop() {
        active = false;
        if (frameId !== null) {
            cancelAnimationFrame(frameId);
            frameId = null;
        }
        if (canvas) canvas.classList.remove('visible');
        if (host) host.classList.remove('scene-3d-active');
        if (world) world.mascot.zzz.style.transform = '';
    }

    window.Scene3D = { start, stop };
})();
