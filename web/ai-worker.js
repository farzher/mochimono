import { TRANSFORMERS_URL } from './ai-models.js';

const DB_NAME = 'mochimono-ai';
const DB_VERSION = 2;
const EMBEDDINGS = 'embeddings';
const METADATA = 'metadata';
const THUMB_VERSION = 3;

const DESCRIPTION_MODEL = 'onnx-community/LFM3-VL-2B-ONNX';
const MASK_MODEL = 'onnx-community/sam3-tracker-ONNX';

const running = new Map();
let dbPromise = null;
let hfPromise = null;
let descriptionPromise = null;
let samPromise = null;

const absoluteUrl = path => new URL(path, self.location.origin).href;
const thumbUrl = hash => absoluteUrl(`/api/thumbs/${hash}?v=${THUMB_VERSION}`);

function post(id, type, payload = {}) { self.postMessage({ id, type, ...payload }); }
function progress(id, stage, done = 0, total = 0, detail = '') { post(id, 'progress', { stage, done, total, detail }); }
function aborted(id) { if (running.get(id)?.aborted) throw new DOMException('Aborted', 'AbortError'); }

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = event => {
      const db = request.result;
      if (!db.objectStoreNames.contains(EMBEDDINGS)) {
        const store = db.createObjectStore(EMBEDDINGS, { keyPath:'id' });
        store.createIndex('model', 'model', { unique:false });
        store.createIndex('hash', 'hash', { unique:false });
      }
      if (!db.objectStoreNames.contains(METADATA)) {
        const store = db.createObjectStore(METADATA, { keyPath:'id' });
        store.createIndex('kind', 'kind', { unique:false });
        store.createIndex('hash', 'hash', { unique:false });
      }
      if (event.oldVersion < 2 && db.objectStoreNames.contains(EMBEDDINGS)) request.transaction.objectStore(EMBEDDINGS).clear();
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    request.onerror = () => { dbPromise = null; reject(request.error); };
  });
  return dbPromise;
}

const requestResult = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
const transactionDone = transaction => new Promise((resolve, reject) => {
  transaction.oncomplete = resolve;
  transaction.onerror = () => reject(transaction.error);
  transaction.onabort = () => reject(transaction.error || new Error('AI database transaction aborted'));
});

async function putMetadata(kind, hash, value) {
  const db = await openDb();
  const tx = db.transaction(METADATA, 'readwrite');
  tx.objectStore(METADATA).put({ id:`${kind}:${hash}`, kind, hash, value, updatedAt:Date.now() });
  await transactionDone(tx);
}

async function getMetadata(kind, hash) {
  const db = await openDb();
  const tx = db.transaction(METADATA, 'readonly');
  const value = await requestResult(tx.objectStore(METADATA).get(`${kind}:${hash}`));
  await transactionDone(tx).catch(() => {});
  return value?.value ?? null;
}

async function hf() { hfPromise ||= import(TRANSFORMERS_URL); return hfPromise; }

async function runtimeOptions(id, label) {
  const module = await hf();
  const canWebGpu = Boolean(self.navigator?.gpu);
  return { module, options:{
    device:canWebGpu ? 'webgpu' : 'wasm',
    dtype:canWebGpu ? 'fp16' : 'q8',
    progress_callback:data => {
      const loaded = Number(data?.loaded) || 0;
      const total = Number(data?.total) || 0;
      const file = String(data?.file || data?.name || '');
      if (total > 0) progress(id, 'model', loaded, total, `${label}${file ? ` · ${file}` : ''}`);
      else if (data?.status) progress(id, 'model', 0, 0, `${label} · ${data.status}`);
    }
  }};
}

async function loadDescriptionModel(id) {
  if (descriptionPromise) return descriptionPromise;
  descriptionPromise = (async () => {
    const { module, options } = await runtimeOptions(id, 'Loading LFM3-VL 2B');
    const { AutoProcessor, AutoModelForImageTextToText, RawImage } = module;
    const load = async (device, dtype) => {
      const common = { ...options, device, dtype };
      const [processor, model] = await Promise.all([
        AutoProcessor.from_pretrained(DESCRIPTION_MODEL, common),
        AutoModelForImageTextToText.from_pretrained(DESCRIPTION_MODEL, common)
      ]);
      return { processor, model, RawImage, backend:device };
    };
    try {
      if (options.device === 'webgpu') return await load('webgpu', {
        embed_tokens:'fp16', vision_encoder:'fp16', decoder_model_merged:'q4f16'
      });
      return await load('wasm', { embed_tokens:'q8', vision_encoder:'q8', decoder_model_merged:'q4' });
    } catch (error) {
      if (options.device !== 'webgpu') throw error;
      progress(id, 'model', 0, 0, 'WebGPU VLM load failed · using WASM CPU');
      return load('wasm', { embed_tokens:'q8', vision_encoder:'q8', decoder_model_merged:'q4' });
    }
  })().catch(error => { descriptionPromise = null; throw error; });
  return descriptionPromise;
}

async function loadSam(id) {
  if (samPromise) return samPromise;
  samPromise = (async () => {
    const { module, options } = await runtimeOptions(id, 'Loading SAM 3');
    const { AutoProcessor, AutoModelForMaskGeneration, RawImage } = module;
    const load = async (device, dtype) => {
      const common = { ...options, device, dtype };
      const [processor, model] = await Promise.all([
        AutoProcessor.from_pretrained(MASK_MODEL, common),
        AutoModelForMaskGeneration.from_pretrained(MASK_MODEL, common)
      ]);
      return { processor, model, RawImage, backend:device };
    };
    try { return await load(options.device, options.device === 'webgpu' ? 'q4f16' : 'q8'); }
    catch (error) {
      if (options.device !== 'webgpu') throw error;
      progress(id, 'model', 0, 0, 'WebGPU mask model load failed · using WASM CPU');
      return load('wasm', 'q8');
    }
  })().catch(error => { samPromise = null; throw error; });
  return samPromise;
}

async function lowDetailDescription(hash) {
  if (typeof OffscreenCanvas !== 'function' || typeof createImageBitmap !== 'function') return '';
  try {
    const response = await fetch(thumbUrl(hash), { cache:'force-cache' });
    if (!response.ok) return '';
    const bitmap = await createImageBitmap(await response.blob());
    const size = 32;
    const canvas = new OffscreenCanvas(size, size);
    const context = canvas.getContext('2d', { willReadFrequently:true });
    context.drawImage(bitmap, 0, 0, size, size);
    bitmap.close?.();
    const pixels = context.getImageData(0, 0, size, size).data;
    const luma = new Float32Array(size * size);
    let sum = 0;
    let sumSq = 0;
    let red = 0;
    let green = 0;
    let blue = 0;
    for (let index = 0; index < luma.length; index++) {
      const offset = index * 4;
      const r = pixels[offset];
      const g = pixels[offset + 1];
      const b = pixels[offset + 2];
      const value = r * .2126 + g * .7152 + b * .0722;
      luma[index] = value;
      sum += value;
      sumSq += value * value;
      red += r;
      green += g;
      blue += b;
    }
    const count = luma.length;
    const mean = sum / count;
    const deviation = Math.sqrt(Math.max(0, sumSq / count - mean * mean));
    let edge = 0;
    let edgeCount = 0;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const index = y * size + x;
        if (x) { edge += Math.abs(luma[index] - luma[index - 1]); edgeCount++; }
        if (y) { edge += Math.abs(luma[index] - luma[index - size]); edgeCount++; }
      }
    }
    edge /= Math.max(1, edgeCount);
    if (deviation > 7 || edge > 4) return '';

    red /= count;
    green /= count;
    blue /= count;
    const spread = Math.max(red, green, blue) - Math.min(red, green, blue);
    let tone;
    if (mean > 235) tone = 'white';
    else if (mean < 20) tone = 'black';
    else if (spread < 14) tone = mean > 180 ? 'light gray' : mean < 75 ? 'dark gray' : 'gray';
    else tone = 'a nearly solid color';
    return `Low-detail image: mostly ${tone}${deviation > 1.5 ? ' or a smooth gradient' : ''}, with no clearly visible subject or readable text.`;
  } catch {
    return '';
  }
}

async function describeImage(id, hash, promptText = '') {
  const kind = 'lfm3-vl-2b-description-v1';
  const cached = await getMetadata(kind, hash);
  if (cached && !promptText) return cached;
  if (!promptText) {
    const lowDetail = await lowDetailDescription(hash);
    if (lowDetail) {
      await putMetadata(kind, hash, lowDetail);
      return lowDetail;
    }
  }
  const { processor, model, RawImage, backend } = await loadDescriptionModel(id);
  aborted(id);
  const prompt = String(promptText || '').trim() ||
    'Briefly describe what is directly visible: the main subjects, setting, and image type if clear. Quote short, clearly readable text exactly as shown. Do not guess at unreadable text, identities, or the file’s purpose. If little is visible, say so.';
  progress(id, 'vlm', 0, 1, `Reading image with LFM3-VL · ${backend === 'webgpu' ? 'WebGPU' : 'WASM CPU'}…`);
  const image = await RawImage.read(thumbUrl(hash));
  const conversation = [{ role:'user', content:[{ type:'image' }, { type:'text', text:prompt }] }];
  const text = processor.apply_chat_template(conversation, { add_generation_prompt:true, enable_thinking:false });
  const inputs = await processor(image, text, { add_special_tokens:false });
  aborted(id);
  const outputs = await model.generate({ ...inputs, max_new_tokens:192, repetition_penalty:1.1 });
  const generated = outputs.slice(null, [inputs.input_ids.dims.at(-1), null]);
  const [decoded] = processor.batch_decode(generated, { skip_special_tokens:true });
  const result = decoded.trim();
  if (!result) throw new Error('LFM3-VL returned no description.');
  if (!promptText) await putMetadata(kind, hash, result);
  progress(id, 'vlm', 1, 1, `Description ready · ${backend === 'webgpu' ? 'WebGPU' : 'WASM CPU'}`);
  return result;
}

function maskOverlap(a, b) {
  let intersection = 0;
  let union = 0;
  for (let i = 0; i < a.length; i++) {
    const left = a[i] > 0, right = b[i] > 0;
    if (left && right) intersection++;
    if (left || right) union++;
  }
  return union ? intersection / union : 0;
}

async function subjectMasks(id, hash) {
  const { processor, model, RawImage, backend } = await loadSam(id);
  aborted(id);
  progress(id, 'mask', 0, 1, `Finding subjects with SAM 3 · ${backend === 'webgpu' ? 'WebGPU' : 'WASM CPU'}…`);
  const image = await RawImage.read(thumbUrl(hash));
  // Each point is a separate foreground prompt on the same image.
  const positions = [.2, .5, .8];
  const points = positions.flatMap(y => positions.map(x => [[x * image.width, y * image.height]]));
  const inputs = await processor(image, { input_points:points });
  aborted(id);
  const { pred_masks, iou_scores, object_score_logits } = await model(inputs);
  const [, , variants] = pred_masks.dims;
  const candidates = Array.from(iou_scores.data, (score, index) => ({
    score, point:Math.floor(index / variants), variant:index % variants
  })).sort((a, b) => b.score - a.score);
  const masks = [];
  const selected = [];
  for (const { score, point, variant } of candidates) {
    if (masks.length === 8 || score < .7) break;
    if (object_score_logits.data[point] <= 0) continue;
    aborted(id);
    const raw = pred_masks.slice(null, [point, point + 1], [variant, variant + 1], null, null);
    if (!raw.data.some(value => value > 0) || selected.some(data => maskOverlap(data, raw.data) > .85)) continue;
    const [mask] = await processor.post_process_masks(raw, inputs.original_sizes, inputs.reshaped_input_sizes);
    selected.push(raw.data);
    masks.push({ dims:mask.dims.slice(-2), data:Uint8Array.from(mask.data, value => value ? 255 : 0) });
  }
  progress(id, 'mask', 1, 1, `${masks.length ? `${masks.length} subject masks` : 'No subject masks returned'} · ${backend === 'webgpu' ? 'WebGPU' : 'WASM CPU'}`);
  return masks;
}

async function handle(id, action, payload) {
  if (action === 'describe') return describeImage(id, String(payload.hash || ''), payload.prompt);
  if (action === 'mask') return subjectMasks(id, String(payload.hash || ''));
  throw new Error(`Unknown AI detail action: ${action}`);
}

self.onmessage = async event => {
  const data = event.data || {};
  const id = String(data.id || '');
  if (!id) return;
  if (data.action === 'cancel') {
    const job = running.get(String(data.cancelId || id));
    if (job) job.aborted = true;
    return;
  }
  running.set(id, { aborted:false });
  try {
    const result = await handle(id, data.action, data.payload || {});
    aborted(id);
    post(id, 'result', { result });
  } catch (error) {
    post(id, 'error', {
      error:error?.name === 'AbortError' ? 'Canceled' : (error?.message || String(error)),
      aborted:error?.name === 'AbortError'
    });
  } finally {
    running.delete(id);
  }
};
