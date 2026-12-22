import { defineConfig } from 'tsup';

const entries = ['index', 'cues', 'vtt', 'segments', 'playback', 'follow', 'timed-text', 'sleep', 'end-mode', 'transport', 'stretch', 'import', 'record', 'commands'];

export default defineConfig({
  entry: { ...Object.fromEntries(entries.map((e) => [e, `src/${e}.ts`])), react: 'src/react.tsx' },
  format: ['cjs', 'esm'],
  dts: true,
  sourcemap: true,
  clean: true,
  // A page has no `process`, and the bundled zustand reads it.
  define: { 'process.env.NODE_ENV': '"production"' },
});
