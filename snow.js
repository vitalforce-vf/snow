/**
 * snow.js — прозрачный слой снегопада поверх существующей страницы.
 *
 *  • 3D-снегопад: параллакс по глубине, турбулентный ветер, вращение, 3 формы снежинок
 *  • "Шальные" снежинки: прилетают, прилипают к стеклу экрана и тают на месте
 *  • Фон НЕ рисуется: renderer alpha + clearAlpha 0
 *  • Один draw call на систему, ветер и вращение считаются на GPU
 *
 * API: window.SnowFX.init(options) / destroy() / pause() / resume() / spawnSticky()
 */

import * as THREE from 'three';

// ============================================================
// НАСТРОЙКИ ПО УМОЛЧАНИЮ
// ============================================================
const DEFAULTS = {
    container: '#snow-overlay',
    count: null,             // null = авто по размеру экрана/устройству
    blending: 'normal',      // 'normal' — матовый снег (виден на любом фоне)
                             // 'additive' — светящаяся метель (только на тёмном)
    color: '#ffffff',        // оттенок снега
    opacity: 1.0,            // общая прозрачность снега
    sizeScale: 1.0,          // масштаб снежинок
    speed: 1.0,              // скорость падения
    wind: 1.0,               // сила турбулентности
    drift: 2.0,              // постоянный снос ветром по X (ед./сек)
    glow: 0.9,               // мягкое свечение вокруг лучей (0 — выключить)
    sticky: true,            // включить "шальные" снежинки
    stickyInterval: [3, 8],  // интервал появления, сек
    stickyMax: 6,            // максимум одновременно
    stickySize: [38, 82],    // размер прилипшей снежинки, CSS px
    maxPixelRatio: 2,
    pauseOnHidden: true,     // не жечь GPU в фоновой вкладке
    respectReducedMotion: true
};

let S = null; // состояние активного экземпляра

// ============================================================
// 1. ТЕКСТУРЫ СНЕЖИНОК (рисуются программно, внешних файлов нет)
// ============================================================
function createSnowflakeTexture(type, glow) {
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d');
    const cx = size / 2, cy = size / 2;

    ctx.clearRect(0, 0, size, size);
    ctx.strokeStyle = '#ffffff';
    ctx.fillStyle = '#ffffff';
    ctx.lineWidth = 2.6;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (glow > 0) {
        ctx.shadowColor = `rgba(215, 232, 255, ${0.9 * glow})`;
        ctx.shadowBlur = 9 * glow;
    }

    const arms = (fn) => {
        for (let i = 0; i < 6; i++) {
            ctx.save();
            ctx.translate(cx, cy);
            ctx.rotate((Math.PI * 2 * i) / 6);
            fn();
            ctx.restore();
        }
    };

    if (type === 0) {
        // Звёздочка с засечками
        arms(() => {
            ctx.beginPath();
            ctx.moveTo(0, 0);
            ctx.lineTo(0, -size * 0.42);
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(0, -size * 0.22); ctx.lineTo(-size * 0.10, -size * 0.30);
            ctx.moveTo(0, -size * 0.22); ctx.lineTo( size * 0.10, -size * 0.30);
            ctx.moveTo(0, -size * 0.34); ctx.lineTo(-size * 0.06, -size * 0.39);
            ctx.moveTo(0, -size * 0.34); ctx.lineTo( size * 0.06, -size * 0.39);
            ctx.stroke();
        });
    } else if (type === 1) {
        // Кристалл: лучи + центральный шестиугольник
        arms(() => {
            ctx.beginPath();
            ctx.moveTo(0, 0); ctx.lineTo(0, -size * 0.38);
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(0, -size * 0.38);
            ctx.lineTo(-size * 0.06, -size * 0.30);
            ctx.lineTo(0, -size * 0.22);
            ctx.lineTo( size * 0.06, -size * 0.30);
            ctx.closePath();
            ctx.stroke();
        });
        ctx.beginPath();
        for (let i = 0; i < 6; i++) {
            const a = (Math.PI * 2 * i) / 6;
            const x = cx + Math.cos(a) * size * 0.085;
            const y = cy + Math.sin(a) * size * 0.085;
            i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
        }
        ctx.closePath();
        ctx.stroke();
    } else {
        // Дендрит: ветвистая
        arms(() => {
            ctx.beginPath();
            ctx.moveTo(0, 0); ctx.lineTo(0, -size * 0.44);
            ctx.stroke();
            for (let j = 1; j <= 3; j++) {
                const y = -size * (0.10 + j * 0.10);
                const len = size * (0.12 - j * 0.02);
                ctx.beginPath();
                ctx.moveTo(0, y); ctx.lineTo(-len, y - len * 0.75);
                ctx.moveTo(0, y); ctx.lineTo( len, y - len * 0.75);
                ctx.stroke();
            }
        });
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return tex;
}

// ============================================================
// 2. ОБЩИЙ ФРАГМЕНТНЫЙ ШЕЙДЕР (поворот UV + выбор формы)
// ============================================================
const FRAGMENT = `
    uniform sampler2D uTex0;
    uniform sampler2D uTex1;
    uniform sampler2D uTex2;
    uniform vec3  uColor;
    uniform float uOpacity;

    varying float vOpacity;
    varying float vRotation;
    varying float vType;
    varying float vMelt;

    vec2 rotateUV(vec2 uv, float a) {
        float s = sin(a), c = cos(a);
        return mat2(c, -s, s, c) * (uv - 0.5) + 0.5;
    }

    void main() {
        vec2 uv = rotateUV(gl_PointCoord, vRotation);
        if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) discard;

        vec4 t;
        if      (vType < 0.5) t = texture2D(uTex0, uv);
        else if (vType < 1.5) t = texture2D(uTex1, uv);
        else                  t = texture2D(uTex2, uv);

        float alpha = t.a;

        // Таяние: сначала исчезают тонкие лучи и ореол, потом ядро
        if (vMelt > 0.0) {
            float edge = vMelt * 0.9;
            alpha *= smoothstep(edge, edge + 0.28, t.a);
        }

        alpha *= vOpacity * uOpacity;
        if (alpha < 0.004) discard;

        gl_FragColor = vec4(uColor * t.rgb, alpha);
        #include <colorspace_fragment>
    }
`;

// ============================================================
// 3. ОСНОВНОЙ СНЕГОПАД (3D, параллакс)
// ============================================================
const MAIN_VERTEX = `
    attribute float aSize;
    attribute float aOpacity;
    attribute float aSpeed;
    attribute float aSeed;
    attribute float aRotation;
    attribute float aSpinSpeed;
    attribute float aType;

    uniform float uTime;
    uniform float uPixelRatio;
    uniform float uSizeScale;
    uniform float uMaxPointSize;
    uniform float uWind;

    varying float vOpacity;
    varying float vRotation;
    varying float vType;
    varying float vMelt;

    void main() {
        vOpacity  = aOpacity;
        vType     = aType;
        vRotation = aRotation + uTime * aSpinSpeed;
        vMelt     = 0.0;

        vec3 pos = position;
        float t = uTime * aSpeed;

        // Две несинхронные волны = естественная турбулентность
        pos.x += (sin(t * 0.60 + aSeed) * 3.4 + sin(t * 0.23 + aSeed * 2.7) * 1.7) * uWind;
        pos.z += cos(t * 0.35 + aSeed * 1.5) * 2.0;

        vec4 mv = modelViewMatrix * vec4(pos, 1.0);
        float ps = aSize * uSizeScale * uPixelRatio * (300.0 / max(-mv.z, 0.001));
        gl_PointSize = clamp(ps, 1.0, uMaxPointSize);
        gl_Position = projectionMatrix * mv;
    }
`;

function createMainSnow(count, textures, opts) {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    camera.position.z = 100;

    const D = 100;                       // глубина сцены по Z
    const geometry = new THREE.BufferGeometry();

    const positions  = new Float32Array(count * 3);
    const sizes      = new Float32Array(count);
    const opacities  = new Float32Array(count);
    const speeds     = new Float32Array(count);
    const seeds      = new Float32Array(count);
    const rotations  = new Float32Array(count);
    const spinSpeeds = new Float32Array(count);
    const types      = new Float32Array(count);

    for (let i = 0; i < count; i++) {
        const i3 = i * 3;
        positions[i3]     = (Math.random() - 0.5) * 200;
        positions[i3 + 1] = (Math.random() - 0.5) * 200;
        // Ближе к камере = больше Z. depth01: 0 — далеко, 1 — у самого стекла
        positions[i3 + 2] = (Math.random() - 0.5) * D;
        const depth01 = (positions[i3 + 2] + D / 2) / D;

        sizes[i]      = 0.55 + depth01 * 2.6;
        opacities[i]  = 0.22 + depth01 * 0.78;
        speeds[i]     = 0.55 + Math.random() * 1.35;
        seeds[i]      = Math.random() * 100;
        rotations[i]  = Math.random() * Math.PI * 2;
        spinSpeeds[i] = (Math.random() - 0.5) * 1.2;
        types[i]      = Math.floor(Math.random() * 3);
    }

    geometry.setAttribute('position',   new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aSize',      new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute('aOpacity',   new THREE.BufferAttribute(opacities, 1));
    geometry.setAttribute('aSpeed',     new THREE.BufferAttribute(speeds, 1));
    geometry.setAttribute('aSeed',      new THREE.BufferAttribute(seeds, 1));
    geometry.setAttribute('aRotation',  new THREE.BufferAttribute(rotations, 1));
    geometry.setAttribute('aSpinSpeed', new THREE.BufferAttribute(spinSpeeds, 1));
    geometry.setAttribute('aType',      new THREE.BufferAttribute(types, 1));

    const material = new THREE.ShaderMaterial({
        uniforms: {
            uTime:         { value: 0 },
            uPixelRatio:   { value: 1 },
            uSizeScale:    { value: opts.sizeScale },
            uMaxPointSize: { value: 256 },
            uWind:         { value: opts.wind },
            uOpacity:      { value: opts.opacity },
            uColor:        { value: new THREE.Color(opts.color) },
            uTex0:         { value: textures[0] },
            uTex1:         { value: textures[1] },
            uTex2:         { value: textures[2] }
        },
        vertexShader: MAIN_VERTEX,
        fragmentShader: FRAGMENT,
        transparent: true,
        depthTest: false,
        depthWrite: false,
        blending: opts.blending === 'additive' ? THREE.AdditiveBlending : THREE.NormalBlending
    });

    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false; // позиции меняются каждый кадр — не отсекать
    scene.add(points);

    return { scene, camera, geometry, material, points, D, W: 200, H: 200 };
}

// ============================================================
// 4. "ШАЛЬНЫЕ" СНЕЖИНКИ (2D-оверлей в пикселях экрана)
// ============================================================
const STICKY_VERTEX = `
    attribute float aSize;
    attribute float aOpacity;
    attribute float aRotation;
    attribute float aType;
    attribute float aMelt;

    uniform float uPixelRatio;
    uniform float uMaxPointSize;

    varying float vOpacity;
    varying float vRotation;
    varying float vType;
    varying float vMelt;

    void main() {
        vOpacity  = aOpacity;
        vRotation = aRotation;
        vType     = aType;
        vMelt     = aMelt;

        gl_PointSize = clamp(aSize * uPixelRatio, 0.0, uMaxPointSize);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
`;

function createStickySystem(textures, opts) {
    const scene = new THREE.Scene();

    // Камера отодвинута по Z, иначе точки в плоскости z=0 попадают в near-clip
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
    camera.position.z = 10;

    const MAX = opts.stickyMax;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position',  new THREE.BufferAttribute(new Float32Array(MAX * 3), 3));
    geometry.setAttribute('aSize',     new THREE.BufferAttribute(new Float32Array(MAX), 1));
    geometry.setAttribute('aOpacity',  new THREE.BufferAttribute(new Float32Array(MAX), 1));
    geometry.setAttribute('aRotation', new THREE.BufferAttribute(new Float32Array(MAX), 1));
    geometry.setAttribute('aType',     new THREE.BufferAttribute(new Float32Array(MAX), 1));
    geometry.setAttribute('aMelt',     new THREE.BufferAttribute(new Float32Array(MAX), 1));

    const material = new THREE.ShaderMaterial({
        uniforms: {
            uPixelRatio:   { value: 1 },
            uMaxPointSize: { value: 256 },
            uOpacity:      { value: opts.opacity },
            uColor:        { value: new THREE.Color(opts.color) },
            uTex0:         { value: textures[0] },
            uTex1:         { value: textures[1] },
            uTex2:         { value: textures[2] }
        },
        vertexShader: STICKY_VERTEX,
        fragmentShader: FRAGMENT,
        transparent: true,
        depthTest: false,
        depthWrite: false,
        blending: opts.blending === 'additive' ? THREE.AdditiveBlending : THREE.NormalBlending
    });

    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    scene.add(points);

    const states = Array.from({ length: MAX }, () => ({
        active: false, phase: 'idle',
        x: 0, y: 0, startX: 0, startY: 0, targetX: 0, targetY: 0,
        size: 0, startSize: 6, targetSize: 50,
        opacity: 0, melt: 0,
        rotation: 0, spin: 0, type: 0,
        timer: 0, flyDuration: 2, stickDuration: 1.5, meltDuration: 1.2
    }));

    return { scene, camera, geometry, material, points, states, MAX };
}

function spawnSticky(sticky, w, h, opts) {
    const st = sticky.states.find(s => !s.active);
    if (!st) return false;

    const side = Math.floor(Math.random() * 4);
    const pad = 70;
    if (side === 0)      { st.startX = (Math.random() - 0.5) * w; st.startY =  h / 2 + pad; }
    else if (side === 1) { st.startX =  w / 2 + pad; st.startY = (Math.random() - 0.5) * h; }
    else if (side === 2) { st.startX = (Math.random() - 0.5) * w; st.startY = -h / 2 - pad; }
    else                 { st.startX = -w / 2 - pad; st.startY = (Math.random() - 0.5) * h; }

    st.targetX = (Math.random() - 0.5) * w * 0.82;
    st.targetY = (Math.random() - 0.5) * h * 0.82;

    st.x = st.startX;
    st.y = st.startY;
    st.startSize = 6;
    st.targetSize = opts.stickySize[0] + Math.random() * (opts.stickySize[1] - opts.stickySize[0]);
    st.size = st.startSize;
    st.opacity = 0;
    st.melt = 0;
    st.rotation = Math.random() * Math.PI * 2;
    st.spin = (Math.random() - 0.5) * 3.0;
    st.type = Math.floor(Math.random() * 3);

    st.timer = 0;
    st.flyDuration      = 1.4 + Math.random() * 1.1;
    st.stickDuration    = 0.9 + Math.random() * 1.6;
    st.meltDuration     = 1.0 + Math.random() * 0.8;

    st.phase = 'fly';
    st.active = true;
    return true;
}

function updateSticky(sticky, dt, w, h, opts, spawnTimer) {
    // Спавн по расписанию
    spawnTimer.value += dt;
    if (spawnTimer.value >= spawnTimer.next) {
        spawnSticky(sticky, w, h, opts);
        spawnTimer.value = 0;
        spawnTimer.next = opts.stickyInterval[0]
            + Math.random() * (opts.stickyInterval[1] - opts.stickyInterval[0]);
    }

    const pos  = sticky.geometry.attributes.position.array;
    const size = sticky.geometry.attributes.aSize.array;
    const op   = sticky.geometry.attributes.aOpacity.array;
    const rot  = sticky.geometry.attributes.aRotation.array;
    const typ  = sticky.geometry.attributes.aType.array;
    const melt = sticky.geometry.attributes.aMelt.array;

    for (let i = 0; i < sticky.MAX; i++) {
        const st = sticky.states[i];

        if (st.active) {
            st.timer += dt;

            if (st.phase === 'fly') {
                const p = Math.min(st.timer / st.flyDuration, 1);
                const e = 1 - Math.pow(1 - p, 3);          // ease-out cubic
                st.x = st.startX + (st.targetX - st.startX) * e;
                st.y = st.startY + (st.targetY - st.startY) * e;
                st.size = st.startSize + (st.targetSize - st.startSize) * e;
                st.opacity = Math.min(p * 3, 1);
                st.rotation += st.spin * dt * (1 - 0.6 * p);

                if (p >= 1) {
                    st.phase = 'stick';
                    st.timer = 0;
                    st.x = st.targetX;
                    st.y = st.targetY;
                    st.rotation = st.rotation; // фиксируем угол
                }
            } else if (st.phase === 'stick') {
                // ПРИЛИПАНИЕ: снежинка абсолютно неподвижна
                // Лёгкий "плюх" при касании стекла (первые 0.15 сек)
                if (st.timer < 0.0) {
                    const k = st.timer / 0.01;
                    st.size = st.targetSize * (1 + 0.12 * Math.sin(k * Math.PI));
                } else {
                    st.size = st.targetSize;
                }
                st.opacity = 1;
                // Вращение НЕ происходит — снежинка замерла

                if (st.timer >= st.stickDuration) {
                    st.phase = 'melt';
                    st.timer = 0.10;
                }
            } else if (st.phase === 'melt') {
                // ТАЯНИЕ: снежинка расплывается на месте, не стекает
                const p = Math.min(st.timer / st.meltDuration, 2);

                // Размер: растёт (расплывается), потом уменьшается
                if (p < 0.0) {
                    // 0-20%: продолжает "расплываться" после плюха
                    const k = p / 0.0;
                    st.size = st.targetSize * (1.12 + 0.13 * k);
                } else if (p < 0.0) {
                    // 20-60%: максимальный размер, начинает уменьшаться
                    const k = (p - 0.0) / 0.4;
                    st.size = st.targetSize * (1.25 - 0.35 * k);
                } else {
                    // 60-100%: быстро уменьшается
                    const k = (p - 0.01) * 0.1;
                    st.size = st.targetSize * (1.00 * (1 - k));
                }

                // Прозрачность: сначала держится, потом падает
                if (p < 5.2) {
                    st.opacity = 1;
                } else if (p < 0.1) {
                    const k = (p - 0.2) / 0.4;
                    st.opacity = 2 - 0.5 / k;
                } else {
                    const k = (p - 0.6) / 0.4;
                    st.opacity = 0.5 * (1 - k);
                }

                // Эрозия в шейдере: лучи исчезают быстрее ядра
                st.melt = Math.pow(p, 0.1);

                // Вращение НЕ происходит — снежинка тает на месте
                // Смещение по Y НЕ происходит — снежинка не стекает

                if (p >= 1) {
                    st.active = false;
                    st.phase = 'idle';
                    st.opacity = 0;
                    st.size = 0;
                    st.melt = 0;
                }
            }
        }

        pos[i * 3]     = st.x;
        pos[i * 3 + 1] = st.y;
        pos[i * 3 + 2] = 0;
        size[i] = st.active ? st.size : 0;
        op[i]   = st.active ? st.opacity : 0;
        rot[i]  = st.rotation;
        typ[i]  = st.type;
        melt[i] = st.melt;
    }

    for (const key of ['position', 'aSize', 'aOpacity', 'aRotation', 'aType', 'aMelt']) {
        sticky.geometry.attributes[key].needsUpdate = true;
    }
}

// ============================================================
// 5. INIT / DESTROY / PAUSE / RESUME
// ============================================================
function autoCount() {
    const mobile = window.matchMedia('(max-width: 768px)').matches
                || (navigator.hardwareConcurrency || 4) <= 4;
    const area = window.innerWidth * window.innerHeight;
    const base = mobile ? 900 : 2200;
    return Math.round(base * Math.min(1.4, Math.max(0.55, area / (1920 * 1080))));
}

function normalizeOptions(input, legacyCount) {
    const opts = { ...DEFAULTS };
    if (typeof input === 'string') opts.container = input;
    else if (input && typeof input === 'object') Object.assign(opts, input);
    if (typeof legacyCount === 'number') opts.count = legacyCount;
    if (!opts.count) opts.count = autoCount();

    if (opts.respectReducedMotion
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        opts.count = Math.min(opts.count, 400);
        opts.speed *= 0.5;
        opts.sticky = false;
    }
    return opts;
}

function init(input, legacyCount) {
    if (S) { console.warn('[SnowFX] уже запущен — сначала destroy()'); return; }

    const container = document.querySelector(
        (typeof input === 'string' && input) ||
        (input && input.container) || DEFAULTS.container
    );
    if (!container) { console.warn('[SnowFX] контейнер не найден'); return; }

    const opts = normalizeOptions(input, legacyCount);

    // --- Прозрачный рендерер: фон НЕ рисуется ---
    let renderer;
    try {
        renderer = new THREE.WebGLRenderer({
            alpha: true,
            antialias: true,
            premultipliedAlpha: true,
            powerPreference: 'low-power'
        });
    } catch (e) {
        console.warn('[SnowFX] WebGL недоступен:', e);
        return;
    }
    renderer.setClearColor(0x000000, 0);   // полная прозрачность
    renderer.setClearAlpha(0);
    renderer.autoClear = false;            // очищаем вручную один раз за кадр
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, opts.maxPixelRatio));
    renderer.domElement.style.background = 'transparent';
    container.appendChild(renderer.domElement);

    const maxPoint = renderer.getContext().getParameter(
        renderer.getContext().ALIASED_POINT_SIZE_RANGE
    )[1] || 256;

    const textures = [0, 1, 2].map(t => createSnowflakeTexture(t, opts.glow));
    const main   = createMainSnow(opts.count, textures, opts);
    const sticky = createStickySystem(textures, opts);

    main.material.uniforms.uMaxPointSize.value = maxPoint;
    sticky.material.uniforms.uMaxPointSize.value = Math.min(maxPoint, 512);

    const spawnTimer = { value: 0, next: 1.5 + Math.random() * 2.5 };
    const clock = new THREE.Clock();
    let rafId = 0, paused = false;

    // --- Размеры и границы объёма снега ---
    function resize() {
        const w = container.clientWidth  || window.innerWidth;
        const h = container.clientHeight || window.innerHeight;
        const pr = Math.min(window.devicePixelRatio || 1, opts.maxPixelRatio);

        renderer.setPixelRatio(pr);
        renderer.setSize(w, h);

        main.camera.aspect = w / h;
        main.camera.updateProjectionMatrix();

        // Объём считается по дальней плоскости, чтобы снег покрывал весь экран
        const distFar = main.camera.position.z + main.D / 2;
        const hFar = 2 * Math.tan((main.camera.fov * Math.PI / 180) / 2) * distFar;
        main.H = hFar * 1.12;
        main.W = hFar * main.camera.aspect * 1.12;

        sticky.camera.left   = -w / 2;
        sticky.camera.right  =  w / 2;
        sticky.camera.top    =  h / 2;
        sticky.camera.bottom = -h / 2;
        sticky.camera.updateProjectionMatrix();

        main.material.uniforms.uPixelRatio.value   = pr;
        sticky.material.uniforms.uPixelRatio.value = pr;
    }
    resize();

    // Разбрасываем частицы уже по актуальным границам
    {
        const p = main.geometry.attributes.position.array;
        for (let i = 0; i < opts.count; i++) {
            p[i * 3]     = (Math.random() - 0.5) * main.W;
            p[i * 3 + 1] = (Math.random() - 0.5) * main.H;
        }
        main.geometry.attributes.position.needsUpdate = true;
    }

    // --- Кадр ---
    function frame() {
        rafId = requestAnimationFrame(frame);
        const dt = Math.min(clock.getDelta(), 0.05);   // защита от «скачка» после паузы
        const time = clock.getElapsedTime();

        main.material.uniforms.uTime.value = time;

        const p    = main.geometry.attributes.position.array;
        const spd  = main.geometry.attributes.aSpeed.array;
        const sz   = main.geometry.attributes.aSize.array;
        const op   = main.geometry.attributes.aOpacity.array;
        const halfW = main.W / 2, halfH = main.H / 2, halfD = main.D / 2;

        for (let i = 0; i < opts.count; i++) {
            const i3 = i * 3;
            const depth01 = (p[i3 + 2] + halfD) / main.D;   // 0 далеко → 1 близко

            // Падение + снос ветром: близкие снежинки быстрее (параллакс)
            p[i3 + 1] -= (0.25 + depth01 * 0.95) * spd[i] * dt * 10 * opts.speed;
            p[i3]     += opts.drift * (0.3 + depth01) * dt * opts.speed;

            // Горизонтальная закольцовка
            if (p[i3] >  halfW) p[i3] -= main.W;
            if (p[i3] < -halfW) p[i3] += main.W;

            // Респаун сверху
            if (p[i3 + 1] < -halfH) {
                p[i3 + 1] = halfH;
                p[i3]     = (Math.random() - 0.5) * main.W;
                p[i3 + 2] = (Math.random() - 0.5) * main.D;
                const d = (p[i3 + 2] + halfD) / main.D;
                sz[i] = 0.55 + d * 2.6;
                op[i] = 0.22 + d * 0.78;
            }
        }
        main.geometry.attributes.position.needsUpdate = true;
        main.geometry.attributes.aSize.needsUpdate = true;
        main.geometry.attributes.aOpacity.needsUpdate = true;

        if (opts.sticky) {
            updateSticky(sticky, dt, container.clientWidth || window.innerWidth,
                         container.clientHeight || window.innerHeight, opts, spawnTimer);
        }

        // Рендер в прозрачный буфер: сначала 3D-снег, затем прилипшие поверх
        renderer.clear(true, true, true);
        renderer.render(main.scene, main.camera);
        renderer.clearDepth();
        if (opts.sticky) renderer.render(sticky.scene, sticky.camera);
    }
    frame();

    // --- Слушатели ---
    const onVisibility = () => {
        if (!opts.pauseOnHidden) return;
        if (document.hidden) { cancelAnimationFrame(rafId); rafId = 0; }
        else if (!paused && !rafId) { clock.getDelta(); frame(); }
    };
    window.addEventListener('resize', resize);
    document.addEventListener('visibilitychange', onVisibility);

    S = {
        opts, container, renderer, textures, main, sticky, clock, spawnTimer,
        resize, onVisibility,
        get rafId() { return rafId; },
        set rafId(v) { rafId = v; },
        get paused() { return paused; },
        set paused(v) { paused = v; },
        frame
    };
}

function destroy() {
    if (!S) return;
    cancelAnimationFrame(S.rafId);
    window.removeEventListener('resize', S.resize);
    document.removeEventListener('visibilitychange', S.onVisibility);

    S.main.geometry.dispose();
    S.main.material.dispose();
    S.sticky.geometry.dispose();
    S.sticky.material.dispose();
    S.textures.forEach(t => t.dispose());

    S.renderer.dispose();
    S.renderer.forceContextLoss?.();
    S.renderer.domElement.remove();

    S = null;
}

function pause() {
    if (!S || S.paused) return;
    S.paused = true;
    cancelAnimationFrame(S.rafId);
    S.rafId = 0;
}

function resume() {
    if (!S || !S.paused) return;
    S.paused = false;
    S.clock.getDelta();      // сбрасываем накопленное время
    S.frame();
}

function spawnStickyNow() {
    if (!S || !S.opts.sticky) return false;
    return spawnSticky(
        S.sticky,
        S.container.clientWidth || window.innerWidth,
        S.container.clientHeight || window.innerHeight,
        S.opts
    );
}

// ============================================================
// 6. ЭКСПОРТ + АВТОЗАПУСК
// ============================================================
window.SnowFX = {
    init, destroy, pause, resume,
    spawnSticky: spawnStickyNow,
    isActive: () => !!S
};

init();