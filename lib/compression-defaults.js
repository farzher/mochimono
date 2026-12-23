import { openWorkDatabase } from './representation-schema.js';
import { randomUUID } from 'node:crypto';

const db = openWorkDatabase();
try {
  const seed = (mediaType, name, options) => {
    if (db.prepare('SELECT 1 FROM compression_presets WHERE media_type=? LIMIT 1').get(mediaType)) return;
    const stamp = Date.now();
    db.prepare('INSERT INTO compression_presets(id,name,media_type,options_json,is_default,created_at,updated_at) VALUES(?,?,?,?,1,?,?)')
      .run(randomUUID(), name, mediaType, JSON.stringify(options), stamp, stamp);
  };

  seed('image', 'Default Image', {
    format:'avif', quality:69, content:'auto', effort:4,
    lossless:false, resizeMax:2560, resizePercent:0
  });
  seed('video', 'Default Video', {
    encoder:'auto', quality:72, effort:7, maxEdge:0, fps:0,
    audio:'normal', videoBitrateKbps:0
  });
} finally {
  db.close();
}
