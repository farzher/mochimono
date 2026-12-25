// One meter per job, not per request, batch or folder. Only the bounded
// in-flight set contributes provisional bytes. Sample the high-water mark
// fed to HTTP: a long video shows a rate before its receipt, but replaying
// a failed body or receiving its acknowledgement doesn't add a second spike.
let nextTransferId = 0;
export function backupTransfer(clock = () => performance.now()) {
  const pending = new Map();
  const transferId = ++nextTransferId;
  // Progress is sampled. Keep a short trail of originals that crossed the wire between samples.
  let names = [], nameSeq = 0;
  const samples = [];
  let confirmed = 0, planned = 0, lastByteAt = 0, highWater = 0;
  let files = 0, total = 0, known = false, filesKnown = false;
  let current, estimatedBytes = 0;
  return {
    folder(count, final, bytes) {
      estimatedBytes = planned + bytes;
      total += count;
      filesKnown = final;
      known = false;
    },
    stored(count) { files += count; },
    checked(records, originals) {
      for (const record of records) estimatedBytes -= record.size;
      for (const record of originals) estimatedBytes += record.size;
    },
    // Only missing originals belong in the transfer total.
    plan(records, final) {
      for (const record of records) planned += record.size;
      known = final;
      if (records.length && !samples.length) samples.push({ time:clock(), bytes:confirmed });
    },
    start(record, name) { pending.set(record, { name, sent:0 }); },
    sent(record, sent) {
      const item = pending.get(record);
      if (!item) return;
      if (!item.sent && sent > 0 && item.name) {
        if (names.length === 128) names = names.slice(-96);
        names.push(item.name);
        nameSeq++;
      }
      current = record;
      item.sent = sent;
      item.stage = null;
      lastByteAt = Date.now();
    },
    stall(record, stage) { if (pending.has(record)) pending.get(record).stage = stage; },
    abandon(record) { pending.delete(record); },
    finish(record, stored) {
      pending.delete(record);
      if (stored) confirmed += record.size;
      else { planned -= record.size; estimatedBytes -= record.size; }
    },
    snapshot() {
      const active = [...pending.values()];
      const sentBytes = confirmed + active.reduce((sum, item) => sum + item.sent, 0);
      highWater = Math.max(highWater, sentBytes);
      const time = clock();
      if (samples.length && time - samples.at(-1).time >= 500) samples.push({ time, bytes:highWater });
      while (samples.length > 2 && time - samples[1].time >= 6000) samples.shift();
      const elapsed = time - samples[0]?.time;
      const speedBps = elapsed >= 500 ? Math.round((highWater - samples[0].bytes) * 1000 / elapsed) : 0;
      // Keep the visible counter steady while a failed request is re-probed or replayed.
      const displayBytes = Math.min(highWater, planned);
      const stage = active[0]?.stage;
      const stalledOn = stage && active.every(item => item.stage === stage) ? stage : null;
      return { backupFiles:{ done:files, total, known:filesKnown }, upload:samples.length ? {
        doneBytes:confirmed, sentBytes, displayBytes, estimatedBytes:Math.max(planned, estimatedBytes), totalBytes:known ? planned : null, speedBps, lastByteAt, stalledOn,
        etaSeconds:known && speedBps && elapsed >= 5000 && !stalledOn ? Math.ceil((planned - sentBytes) / speedBps) : 0,
        transferId, nameSeq, names:names.slice(),
        current:pending.get(current)?.name || active.find(item => !item.stage)?.name || active[0]?.name, concurrent:active.length
      } : null };
    }
  };
}

// Overlap publication, dedup checks and uploads for disjoint batches.
// A repeated hash must see the prior owner's receipt or invalidation.
export function batchPipeline(consume, workers) {
  const pending = new Set(), owners = new Map();
  let failure;
  function check() { if (failure) throw failure; }
  async function drain() {
    await Promise.all(pending);
    check();
  }
  return {
    async submit(batch, packed) {
      // Both formats share upload slots and hash dependencies. A format change
      // alone doesn't require waiting for all outstanding receipts.
      if (pending.size >= workers + 2) await Promise.race(pending);
      check();
      const hashes = new Set(batch.map(record => record.hash));
      const dependencies = new Set();
      for (const hash of hashes) if (owners.has(hash)) dependencies.add(owners.get(hash));
      const work = Promise.all(dependencies).then(() => {
        check();
        return consume(batch, packed);
      }).catch(error => { failure ||= error; }).finally(() => {
        pending.delete(work);
        for (const hash of hashes) if (owners.get(hash) === work) owners.delete(hash);
      });
      pending.add(work);
      for (const hash of hashes) owners.set(hash, work);
    },
    get busy() { return pending.size > 0; },
    check, drain
  };
}
