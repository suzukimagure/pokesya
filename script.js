// ==========================================
// ポケット証明写真（ポケ写）
// 写真は端末内でのみ処理する。サーバー送信は一切しない。
// ==========================================

// ---------- 規格 ----------
const DPI = 300;
function mmToPx(mm) { return Math.round(mm * DPI / 25.4); }

const SPECS = {
    resume:   { label: '履歴書',        widthMm: 30, heightMm: 40, note: '履歴書・エントリーシート用（縦40mm×横30mm）。' },
    passport: { label: 'パスポート',    widthMm: 35, heightMm: 45, note: 'パスポート用（縦45mm×横35mm）。加工に厳しいため、背景は「そのまま」推奨です。', passport: true },
    mynumber: { label: 'マイナンバー',  widthMm: 35, heightMm: 45, note: 'マイナンバーカード用（縦45mm×横35mm）。' },
    license:  { label: '運転免許',      widthMm: 24, heightMm: 30, note: '運転免許証用（縦30mm×横24mm）。' }
};
for (const key of Object.keys(SPECS)) {
    SPECS[key].widthPx = mmToPx(SPECS[key].widthMm);
    SPECS[key].heightPx = mmToPx(SPECS[key].heightMm);
}

// 顔ガイド（写真の縦に対する比率）: 頭のてっぺんとあごの位置
const GUIDE = { top: 0.08, chin: 0.80 };

// L判シート（127×89mm @300dpi）に何枚入るか
function sheetLayout(spec) {
    const sheetW = mmToPx(127), sheetH = mmToPx(89);
    const margin = 24, gap = 12;
    const cols = Math.max(1, Math.floor((sheetW - margin * 2 + gap) / (spec.widthPx + gap)));
    const rows = Math.max(1, Math.floor((sheetH - margin * 2 + gap) / (spec.heightPx + gap)));
    return { sheetW, sheetH, margin, gap, cols, rows, count: cols * rows };
}

// 画像を枠いっぱいに覆う基本倍率と中央配置のオフセット
function coverTransform(imgW, imgH, frameW, frameH, zoom, offsetX, offsetY) {
    const scale = Math.max(frameW / imgW, frameH / imgH) * zoom;
    const w = imgW * scale, h = imgH * scale;
    const x = (frameW - w) / 2 + offsetX;
    const y = (frameH - h) / 2 + offsetY;
    return { scale, w, h, x, y };
}

// ---------- 状態 ----------
let currentSpecKey = 'resume';
let stream = null;
let sourceCanvas = null;   // 撮影/選択した元の写真
let personCanvas = null;   // 背景を抜いた人物だけの画像（置き換え用）
let bgColor = 'original';
let zoom = 1, offsetX = 0, offsetY = 0;
let segmenter = null, segmentFailed = false;

// ---------- 初期化 ----------
document.addEventListener('DOMContentLoaded', () => {
    renderSpecList();
    updateSpecNote();
    drawGuide();

    document.getElementById('startCameraBtn').addEventListener('click', startCamera);
    document.getElementById('captureBtn').addEventListener('click', capture);
    document.getElementById('fileInput').addEventListener('change', onFileSelected);
    document.getElementById('zoomRange').addEventListener('input', e => { zoom = Number(e.target.value); renderEdit(); });
    document.querySelectorAll('.bg-btn').forEach(btn =>
        btn.addEventListener('click', () => setBackground(btn.dataset.bg)));
    document.getElementById('downloadBtn').addEventListener('click', downloadSingle);
    document.getElementById('sheetBtn').addEventListener('click', downloadSheet);
    document.getElementById('retakeBtn').addEventListener('click', () => {
        document.getElementById('editSection').hidden = true;
        document.getElementById('shootSection').scrollIntoView({ behavior: 'smooth' });
    });
    setupDrag();
    window.addEventListener('resize', drawGuide);
});

function currentSpec() { return SPECS[currentSpecKey]; }

function renderSpecList() {
    const list = document.getElementById('specList');
    list.innerHTML = Object.entries(SPECS).map(([key, s]) => `
        <button type="button" class="spec-btn ${key === currentSpecKey ? 'active' : ''}" data-spec="${key}">
            ${s.label}<br><small>${s.heightMm}×${s.widthMm}mm</small>
        </button>
    `).join('');
    list.querySelectorAll('.spec-btn').forEach(btn =>
        btn.addEventListener('click', () => {
            currentSpecKey = btn.dataset.spec;
            renderSpecList();
            updateSpecNote();
            drawGuide();
            if (sourceCanvas) { resetFraming(); renderEdit(); }
        }));
}

function updateSpecNote() {
    document.getElementById('specNote').textContent = currentSpec().note;
    document.getElementById('passportWarn').hidden = !(currentSpec().passport && bgColor !== 'original');
}

// ---------- ガイド枠 ----------
function drawGuide() {
    const canvas = document.getElementById('guideCanvas');
    const wrap = canvas.parentElement;
    if (!wrap || wrap.clientWidth === 0) return;
    canvas.width = wrap.clientWidth;
    canvas.height = wrap.clientHeight;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const spec = currentSpec();
    const aspect = spec.widthPx / spec.heightPx;
    let rectH = canvas.height * 0.94;
    let rectW = rectH * aspect;
    if (rectW > canvas.width * 0.94) { rectW = canvas.width * 0.94; rectH = rectW / aspect; }
    const rx = (canvas.width - rectW) / 2, ry = (canvas.height - rectH) / 2;

    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.clearRect(rx, ry, rectW, rectH);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.strokeRect(rx, ry, rectW, rectH);

    // 顔の楕円と、てっぺん/あごの線
    const topY = ry + rectH * GUIDE.top;
    const chinY = ry + rectH * GUIDE.chin;
    ctx.strokeStyle = '#ffd54f';
    ctx.setLineDash([6, 4]);
    ctx.beginPath(); ctx.moveTo(rx, topY); ctx.lineTo(rx + rectW, topY); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(rx, chinY); ctx.lineTo(rx + rectW, chinY); ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.ellipse(canvas.width / 2, (topY + chinY) / 2, rectW * 0.26, (chinY - topY) / 2, 0, 0, Math.PI * 2);
    ctx.stroke();
}

// ---------- カメラ ----------
async function startCamera() {
    try {
        stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: 'user' }, audio: false
        });
        const video = document.getElementById('video');
        video.srcObject = stream;
        document.getElementById('captureBtn').disabled = false;
        video.addEventListener('loadedmetadata', drawGuide, { once: true });
    } catch {
        alert('カメラを起動できませんでした。ブラウザのカメラ許可を確認するか、「写真を選ぶ」から画像を選んでください。');
    }
}

function capture() {
    const video = document.getElementById('video');
    if (!video.videoWidth) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    // プレビューは鏡像表示のため、保存用に左右を戻す
    ctx.translate(canvas.width, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(video, 0, 0);
    setSource(canvas);
}

function onFileSelected(event) {
    const file = event.target.files[0];
    if (!file) return;
    const img = new Image();
    img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        canvas.getContext('2d').drawImage(img, 0, 0);
        URL.revokeObjectURL(img.src);
        setSource(canvas);
    };
    img.src = URL.createObjectURL(file);
    event.target.value = '';
}

function setSource(canvas) {
    sourceCanvas = canvas;
    personCanvas = null;
    bgColor = 'original';
    resetFraming();
    document.getElementById('editSection').hidden = false;
    updateSpecNote();
    renderEdit();
    document.getElementById('editSection').scrollIntoView({ behavior: 'smooth' });
}

function resetFraming() {
    zoom = 1; offsetX = 0; offsetY = 0;
    document.getElementById('zoomRange').value = '1';
}

// ---------- 背景処理（端末内セグメンテーション） ----------
async function setBackground(value) {
    bgColor = value;
    updateSpecNote();
    if (value !== 'original' && !personCanvas && !segmentFailed) {
        await buildPersonCanvas();
    }
    renderEdit();
}

function buildPersonCanvas() {
    return new Promise(resolve => {
        if (typeof SelfieSegmentation === 'undefined') {
            segmentFailed = true;
            document.getElementById('bgStatus').textContent =
                '背景の置き換え用ライブラリを読み込めなかったため、この環境では背景を変更できません。';
            resolve();
            return;
        }
        document.getElementById('bgStatus').textContent = '背景を処理しています…';
        // 処理用に最大幅720へ縮小した画像でマスクを作る
        const scale = Math.min(1, 720 / sourceCanvas.width);
        const work = document.createElement('canvas');
        work.width = Math.round(sourceCanvas.width * scale);
        work.height = Math.round(sourceCanvas.height * scale);
        work.getContext('2d').drawImage(sourceCanvas, 0, 0, work.width, work.height);

        segmenter = new SelfieSegmentation({
            locateFile: file => `https://cdn.jsdelivr.net/npm/@mediapipe/selfie_segmentation/${file}`
        });
        segmenter.setOptions({ modelSelection: 1 });
        segmenter.onResults(results => {
            const person = document.createElement('canvas');
            person.width = sourceCanvas.width;
            person.height = sourceCanvas.height;
            const pctx = person.getContext('2d');
            pctx.drawImage(results.segmentationMask, 0, 0, person.width, person.height);
            pctx.globalCompositeOperation = 'source-in';
            pctx.drawImage(sourceCanvas, 0, 0);
            personCanvas = person;
            document.getElementById('bgStatus').textContent = '背景を置き換えました（処理は端末内で完結しています）。';
            resolve();
        });
        segmenter.send({ image: work }).catch(() => {
            segmentFailed = true;
            document.getElementById('bgStatus').textContent = '背景の処理に失敗しました。「そのまま」をお使いください。';
            resolve();
        });
    });
}

// ---------- 編集キャンバス ----------
function renderTo(ctx, frameW, frameH, zoomValue, ox, oy) {
    ctx.clearRect(0, 0, frameW, frameH);
    const img = (bgColor !== 'original' && personCanvas) ? personCanvas : sourceCanvas;
    if (bgColor !== 'original') {
        ctx.fillStyle = bgColor;
        ctx.fillRect(0, 0, frameW, frameH);
    }
    const t = coverTransform(img.width, img.height, frameW, frameH, zoomValue, ox, oy);
    ctx.drawImage(img, t.x, t.y, t.w, t.h);
}

function renderEdit() {
    if (!sourceCanvas) return;
    const spec = currentSpec();
    const canvas = document.getElementById('editCanvas');
    canvas.width = spec.widthPx;
    canvas.height = spec.heightPx;
    renderTo(canvas.getContext('2d'), spec.widthPx, spec.heightPx, zoom, offsetX, offsetY);
}

function setupDrag() {
    const canvas = document.getElementById('editCanvas');
    let dragging = false, lastX = 0, lastY = 0;
    canvas.addEventListener('pointerdown', e => {
        dragging = true; lastX = e.clientX; lastY = e.clientY;
        canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointermove', e => {
        if (!dragging || !sourceCanvas) return;
        const rect = canvas.getBoundingClientRect();
        const ratio = canvas.width / rect.width;
        offsetX += (e.clientX - lastX) * ratio;
        offsetY += (e.clientY - lastY) * ratio;
        lastX = e.clientX; lastY = e.clientY;
        renderEdit();
    });
    canvas.addEventListener('pointerup', () => { dragging = false; });
    canvas.addEventListener('pointercancel', () => { dragging = false; });
}

// ---------- 保存 ----------
function downloadCanvas(canvas, filename) {
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/jpeg', 0.92);
    a.download = filename;
    a.click();
}

function downloadSingle() {
    const spec = currentSpec();
    const canvas = document.createElement('canvas');
    canvas.width = spec.widthPx;
    canvas.height = spec.heightPx;
    renderTo(canvas.getContext('2d'), spec.widthPx, spec.heightPx, zoom, offsetX, offsetY);
    downloadCanvas(canvas, `pokesha-${currentSpecKey}-${spec.widthMm}x${spec.heightMm}mm.jpg`);
}

function downloadSheet() {
    const spec = currentSpec();
    const layout = sheetLayout(spec);
    const canvas = document.createElement('canvas');
    canvas.width = layout.sheetW;
    canvas.height = layout.sheetH;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, layout.sheetW, layout.sheetH);

    // 1枚分の絵をオフスクリーンで作って並べる
    const one = document.createElement('canvas');
    one.width = spec.widthPx;
    one.height = spec.heightPx;
    renderTo(one.getContext('2d'), spec.widthPx, spec.heightPx, zoom, offsetX, offsetY);

    const totalW = layout.cols * spec.widthPx + (layout.cols - 1) * layout.gap;
    const totalH = layout.rows * spec.heightPx + (layout.rows - 1) * layout.gap;
    const startX = (layout.sheetW - totalW) / 2;
    const startY = (layout.sheetH - totalH) / 2;
    for (let r = 0; r < layout.rows; r++) {
        for (let c = 0; c < layout.cols; c++) {
            const x = startX + c * (spec.widthPx + layout.gap);
            const y = startY + r * (spec.heightPx + layout.gap);
            ctx.drawImage(one, x, y);
            ctx.strokeStyle = '#cccccc';
            ctx.strokeRect(x, y, spec.widthPx, spec.heightPx);
        }
    }
    downloadCanvas(canvas, `pokesha-sheet-${currentSpecKey}.jpg`);
}

// Node等のテスト環境向け（ブラウザでは無視される）
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { SPECS, mmToPx, sheetLayout, coverTransform, GUIDE };
}
