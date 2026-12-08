import { registerHooks } from 'node:module';
import { availableParallelism } from 'node:os';

// The Windows tray owns this process through its private stdin pipe.
if (process.env.MOCHIMONO_TRAY === '1') {
  process.stdin.once('end', () => process.exit(0));
  process.stdin.resume();
}

const cpus = Math.max(1, availableParallelism());
process.env.MOCHIMONO_THUMBNAIL_WORKERS ||= String(Math.max(2, Math.min(8, Math.ceil(cpus / 2))));
process.env.MOCHIMONO_THUMBNAIL_VIDEO_WORKERS ||= String(Math.max(1, Math.min(2, Math.ceil(cpus / 4))));
process.env.MOCHIMONO_PROVIDER_THUMBNAIL_WORKERS ||= String(Math.max(2, Math.min(8, Math.ceil(cpus / 2))));
process.env.MOCHIMONO_PROVIDER_THUMBNAIL_VIDEO_WORKERS ||= '2';
process.env.MOCHIMONO_PROVIDER_SHARP_WORKERS ||= process.env.MOCHIMONO_PROVIDER_THUMBNAIL_WORKERS;

const agentSyncUrl = new URL('./lib/agent-sync.js', import.meta.url).href;
const agentUrl = new URL('./agent.js', import.meta.url).href;
const clientGatewayUrl = new URL('./client-gateway.js', import.meta.url).href;
const thumbnailLazyUrl = new URL('./lib/thumbnail-agent-lazy.js', import.meta.url).href;
const clientExperimentalLazyUrl = new URL('./lib/client-experimental-lazy.js', import.meta.url).href;
const clientProviderLazyUrl = new URL('./lib/client-provider-api-lazy.js', import.meta.url).href;
const experimentalGatewayImports = new Set([
  './lib/compression-work.js',
  './lib/image-optimize-cloud.js',
  './lib/image-optimize.js',
  './lib/video-optimize.js'
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier === './thumbnail-agent.js' && context.parentURL === agentSyncUrl) ||
        (specifier === './lib/thumbnail-agent.js' && context.parentURL === agentUrl)) {
      return { url:thumbnailLazyUrl, shortCircuit:true };
    }
    if (context.parentURL === clientGatewayUrl) {
      if (experimentalGatewayImports.has(specifier)) return { url:clientExperimentalLazyUrl, shortCircuit:true };
      if (specifier === './lib/client-providers.js') return { url:clientProviderLazyUrl, shortCircuit:true };
    }
    return nextResolve(specifier, context);
  }
});

const { startProtectionAgent } = await import('./lib/protection-agent.js');
await startProtectionAgent().catch(error => console.error('Protection agent failed', error));

// Bring up backup/protection first. Sync can start the thumbnail worker on
// its own; other library media services stay lazy until the Library is opened.
await import('./agent.js');
try {
  await import('./lib/friend-storage.js');
} catch (error) {
  console.error('Friend Drive failed to start', error);
}
